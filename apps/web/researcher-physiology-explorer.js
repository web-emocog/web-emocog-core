(function (global) {
  'use strict';
  const math = global.WecogPhysiologyExplorer;
  const profiles = ['all', 'medium', 'high'];
  const WIDTH = 1000, HEIGHT = 170, LEFT = 65, RIGHT = 983, TOP = 14, BOTTOM = 142;
  const gapTone = { warming_up: 'warm', face_missing: 'source', face_position: 'source', chest_out_of_frame: 'source',
    confidence_below_threshold: 'score', profile_threshold: 'score', analysis_unavailable: 'source', paused: 'pause',
    no_estimate: 'no-estimate' };
  const labels = tr => ({
    warming_up: tr('Набор окна расчёта','Warming up'), face_missing: tr('Лицо вне кадра','Face not detected'),
    face_position: tr('Положение лица','Face position'), chest_out_of_frame: tr('Грудная клетка вне кадра','Chest region out of frame'),
    confidence_below_threshold: tr('Низкое доверие','Low confidence'), profile_threshold: tr('Ниже порога профиля','Below profile threshold'),
    no_estimate: tr('Модуль не выдал оценку','No estimate from the module'),
    analysis_unavailable: tr('Анализ недоступен','Analysis unavailable'),
    paused: tr('Пауза','Paused'), unknown: tr('Причина не записана','Cause not recorded')
  });
  const profileLabels = tr => [tr('Все (>20%)','All (>20%)'), tr('Среднее (≥50%)','Medium (≥50%)'), tr('Высокое (≥80%)','High (≥80%)')];
  const clock = ms => (ms / 1000).toFixed(3).replace(/\.?0+$/, '');
  const target = (host, name) => host.querySelector(`[data-physio-${name}]`);
  const durationText = (ms, tr, fmt) => {
    if (ms > 0 && ms < 1000) return fmt(ms / 1000, 3) + ' ' + tr('с','s');
    const seconds = (ms % 60000) / 1000;
    return String(Math.floor(ms / 60000)).padStart(2, '0') + ':' + (seconds < 10 ? '0' : '') + fmt(seconds, 3);
  };
  const percentText = (value, fmt) => (value > 0 && value < .1 ? '<' + fmt(.1, 1)
    : value >= 99.95 && value < 100 ? '>' + fmt(99.9, 1) : fmt(value, 1)) + '%';
  const gapLegend = tr => [
    ['pause', tr('Пауза','Pause')], ['source', tr('Источник недоступен','Source unavailable')],
    ['warm', tr('Набор окна','Warming up')], ['score', tr('Низкое доверие или ниже порога','Low score or below profile threshold')],
    ['no-estimate', tr('Нет оценки','No estimate')], ['unknown', tr('Причина не записана','Cause not recorded')]
  ];
  function gapPattern(ctx, kind, color) {
    const tile = document.createElement('canvas');
    tile.width = tile.height = 8;
    const ink = tile.getContext('2d');
    if (!ink) return color;
    ink.fillStyle = ink.strokeStyle = color;
    ink.lineWidth = 1.4;
    ink.beginPath();
    if (kind === 'pause' || kind === 'unknown') {
      ink.moveTo(-2, 2); ink.lineTo(2, -2);
      ink.moveTo(-2, 10); ink.lineTo(10, -2);
      ink.moveTo(6, 10); ink.lineTo(10, 6);
      if (kind === 'unknown') { ink.moveTo(0, 0); ink.lineTo(8, 8); }
    } else if (kind === 'source') {
      ink.moveTo(3, 0); ink.lineTo(3, 8);
    } else if (kind === 'score') {
      ink.moveTo(0, 3); ink.lineTo(8, 3);
    } else {
      ink.fillRect(2, 2, kind === 'warm' ? 3 : 1.5, 1.5);
    }
    ink.stroke();
    return ctx.createPattern(tile, 'repeat') || color;
  }

  function html(tr) {
    const chart = (kind, label) => `<div class="physio-explorer-channel" data-physio-panel="${kind}">
      <h4>${label}</h4>
      <canvas width="${WIDTH}" height="${HEIGHT}" role="img" aria-label="${label}" data-physio-${kind}></canvas>
      <i class="physio-explorer-cursor" aria-hidden="true"></i>
    </div>`;
    return `<details class="physio-explorer" data-physio-explorer>
      <summary>${tr('Синхронная шкала ЧСС и дыхания','Synchronized heart rate and respiration')}</summary>
      <p>${tr('От начала сессии, в секундах. Вертикальные линии отмечают сохранённые границы проб и блоков, полосы — пропуски. Курсор не подставляет значения между оценками.','Seconds from session start. Vertical lines mark recorded trial and block boundaries; bands mark gaps. The cursor does not fill values between estimates.')}</p>
      <p>${tr('Исследовательские оценки: балл доверия не гарантирует точность. Покрытие профилей считается на выбранном интервале, а не только среди сохранённых точек.','Research estimates: confidence does not guarantee accuracy. Profile coverage is relative to the selected time range, not just the saved points.')}</p>
      <div class="physio-explorer-actions">
        <label>${tr('Профиль ЧСС','HR profile')} <select data-physio-profile>${profileLabels(tr).map((label, index) =>
          `<option value="${profiles[index]}">${label}</option>`).join('')}</select></label>
        <label>${tr('От, с','From, s')} <input data-physio-from type="number" min="0" step="0.001" inputmode="decimal"></label>
        <label>${tr('До, с','To, s')} <input data-physio-to type="number" min="0" step="0.001" inputmode="decimal"></label>
        <button type="button" class="btn" data-physio-apply>${tr('Показать интервал','Show interval')}</button>
        <button type="button" class="btn" data-physio-csv>${tr('Скачать CSV среза','Download slice CSV')}</button>
      </div>
      <div class="physio-explorer-actions physio-explorer-navigation">
        <div class="physio-explorer-zoom" role="group" aria-label="${tr('Готовые масштабы','Zoom presets')}">
          <button type="button" class="btn" data-physio-zoom="15000" aria-pressed="false">${tr('15 с','15 s')}</button>
          <button type="button" class="btn" data-physio-zoom="60000" aria-pressed="false">${tr('1 мин','1 min')}</button>
          <button type="button" class="btn" data-physio-reset aria-pressed="true">${tr('Вся сессия','Whole session')}</button>
        </div>
        <label data-physio-trial-control hidden>${tr('Перейти к пробе','Jump to trial')} <select data-physio-trial>
          <option value="">${tr('Выберите пробу','Choose a trial')}</option>
        </select></label>
      </div>
      <p role="status" data-physio-status></p>
      <div data-physio-coverage></div>
      <div data-physio-legend></div>
      <div class="physio-explorer-plot-viewport" tabindex="0" role="region" aria-label="${tr('Графики ЧСС и дыхания','Heart rate and respiration plots')}">
        <div class="physio-explorer-plot" data-physio-plot>
          ${chart('hr', tr('ЧСС, уд/мин','Heart rate, bpm'))}
          ${chart('rr', tr('Дыхание, дых/мин','Respiration, breaths/min'))}
        </div>
      </div>
      <label class="physio-explorer-range">${tr('Курсор времени','Time cursor')}
        <input data-physio-cursor type="range" min="0" max="0" step="1" value="0">
      </label>
      <p data-physio-readout></p>
      <div data-physio-profiles></div>
      <details class="physio-explorer-gaps"><summary>${tr('Карта пропусков: причины и длительность','Gap map: reasons and duration')}</summary>
        <div data-physio-gaps></div>
      </details>
    </details>`;
  }

  function bind(host, data, { tr, escapeHtml: esc, formatMetricNumber: fmt, triggerDownload, initial, changeProfile }) {
    if (!host || !math) return null;
    const intervals = data?.physiologyIntervals;
    const passive = global.EmocogPassiveMetrics;
    const heart = passive.heartRateConfidenceProfiles(intervals), breath = passive.respirationSeriesSummary(intervals);
    const hasHeart = heart?.profiles[0]?.count > 0, hasBreath = breath?.count > 0;
    const through = intervals?.throughMs;
    if ((!heart && !breath) || !(through > 0)) { host.hidden = true; return null; }
    const names = labels(tr), profileNames = profileLabels(tr);
    const empty = tr('Нет сохранённого ряда','No saved series');
    const hrLabel = tr('ЧСС','HR'), rrLabel = tr('Дыхание','Respiration');
    const known = id => (intervals.gapLog?.spans || []).filter(row => row.channel === id);
    const markers = new Map();
    const mark = (value, strong) => {
      if (Number.isFinite(value) && value >= 0 && value <= through) markers.set(value, Boolean(strong || markers.get(value)));
    };
    (intervals.blocks || []).forEach(block => { mark(block.startMs, true); mark(block.endMs, true); });
    const trials = new Map();
    const addTrial = (onset, offset, trial, key) => {
      if (!Number.isFinite(onset) || onset < 0 || onset >= through) return;
      const finish = Number.isFinite(offset) && offset > onset ? Math.min(offset, through) : null;
      mark(onset, false);
      if (finish !== null) mark(finish, false);
      const prior = trials.get(key);
      if (!prior || (prior.finish === null && finish !== null))
        trials.set(key, { onset, finish, index: prior?.index ?? trial.presentationIndex ?? trial.trialIndex });
    };
    (data.trialAttempts || []).forEach((trial, index) => addTrial(trial.presentationStartMs, trial.presentationEndMs,
      trial, trial.presentationId ?? 'attempt:' + index));
    const trialEntries = [...trials.values()].sort((a,b) => a.onset - b.onset);
    const trial = target(host, 'trial');
    if (trialEntries.length) {
      target(host, 'trial-control').hidden = false;
      trialEntries.forEach(({ onset, index }, i) => trial.add(new Option(
        `${tr('Проба','Trial')} ${Number.isSafeInteger(index) && index > 0 ? index : i + 1} · ${fmt(onset / 1000, 2)} ${tr('с','s')}`, String(i))));
    }
    const from = target(host, 'from'), to = target(host, 'to'), input = target(host, 'cursor'), select = target(host, 'profile');
    select.disabled = !hasHeart;
    from.max = to.max = String(through / 1000);
    let start = 0, end = through, at = 0, selected = profiles.includes(initial) ? initial : 'all', channels = [], dirty = true;
    let zoom = 'full';
    select.value = selected;
    target(host, 'legend').innerHTML = `<ul class="physio-explorer-legend" aria-label="${tr('Легенда пропусков','Gap legend')}">${gapLegend(tr)
      .map(([kind, label]) => `<li><span class="physio-gap-key ${kind}" aria-hidden="true"></span>${label}</li>`).join('')}</ul>`;
    const x = t => LEFT + (t - start) / (end - start) * (RIGHT - LEFT);
    const percent = value => percentText(value, fmt);
    const duration = ms => durationText(ms, tr, fmt);
    const cursor = () => {
      input.value = String(at - start);
      host.style.setProperty('--physio-cursor', (x(at) / WIDTH * 100) + '%');
      const readout = [fmt(at / 1000, 3) + ' ' + tr('с','s'), ...(at >= end
        ? [tr('Конец среза не включён','End of slice (excluded)')] : channels.map(ch => {
        const index = math.lowerBound(ch.rows, at);
        const next = ch.rows[index], prev = ch.rows[index - 1];
        const connected = next?.connectsPrevious && prev && prev.tMs <= at;
        const row = next?.tMs === at ? next : connected && (prev.tMs < start ? next : next.tMs >= end ? prev
          : next.tMs - at < at - prev.tMs ? next : prev);
        if (!row || row.tMs < start || row.tMs >= end) {
          if (connected) return ch.label + ': ' + tr('Покрытое время без записанной точки в срезе','Covered time; no recorded point in the slice');
          let left = 0, right = ch.gaps.length;
          while (left < right) {
            const middle = (left + right) >>> 1;
            if (ch.gaps[middle].endMs <= at) left = middle + 1;
            else right = middle;
          }
          const gap = ch.gaps[left];
          const reason = gap?.startMs <= at ? gap.reason : 'unknown';
          return ch.label + ': ' + (!ch.available && reason === 'unknown' ? empty : names[reason]);
        }
        return ch.label + ': ' + fmt(row.bpm, 2) + ' ' + ch.displayUnit + ' · ' + fmt(row.tMs / 1000, 3) + ' ' + tr('с','s');
      }))].join(' · ');
      input.setAttribute('aria-valuetext', readout);
      target(host, 'readout').textContent = readout;
    };
    function paint(canvas, channel, css) {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const color = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
      ctx.clearRect(0, 0, WIDTH, HEIGHT);
      ctx.font = '16px sans-serif';
      ctx.fillStyle = color('--muted','#596661');
      const series = channel.rows;
      const lo = math.lowerBound(series, start), hi = math.lowerBound(series, end);
      const first = Math.max(0, lo - (series[lo]?.connectsPrevious ? 1 : 0));
      const last = Math.min(series.length, hi + (series[hi]?.connectsPrevious ? 1 : 0));
      let low = Infinity, high = -Infinity;
      for (let i = first; i < last; i++) { low = Math.min(low, series[i].bpm); high = Math.max(high, series[i].bpm); }
      if (!Number.isFinite(low)) { low = channel.id === 'heartRate' ? 45 : 6; high = channel.id === 'heartRate' ? 180 : 24; }
      const pad = Math.max(.5, (high - low) * .08);
      low -= pad; high += pad;
      const y = bpm => BOTTOM - (bpm - low) / (high - low) * (BOTTOM - TOP);
      ctx.save();
      ctx.beginPath(); ctx.rect(LEFT, TOP, RIGHT - LEFT, BOTTOM - TOP); ctx.clip();
      const colors = {
        source: color('--physio-source','#a5523a'), warm: color('--physio-warm','#9a741e'),
        score: color('--physio-score','#36649a'), pause: color('--physio-pause','#6f726e'),
        'no-estimate': color('--physio-no-estimate','#596661'), unknown: color('--muted','#596661')
      };
      const gapPatterns = new Map();
      for (const gap of channel.gaps) {
        const a = x(gap.startMs), b = x(gap.endMs);
        const kind = gapTone[gap.reason] || 'unknown';
        ctx.fillStyle = colors[kind]; ctx.globalAlpha = .11;
        ctx.fillRect(a, TOP, b - a, BOTTOM - TOP);
        if (!gapPatterns.has(kind)) gapPatterns.set(kind, gapPattern(ctx, kind, color('--text','#19372d')));
        ctx.fillStyle = gapPatterns.get(kind); ctx.globalAlpha = .7;
        ctx.fillRect(a, TOP, b - a, BOTTOM - TOP);
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = color('--stroke','#c8cfcb');
      ctx.beginPath();
      for (let i = 0; channel.available && i <= 4; i++) {
        const yp = y(low + (high - low) * i / 4);
        ctx.moveTo(LEFT, yp); ctx.lineTo(RIGHT, yp);
      }
      ctx.stroke();
      for (const strong of [false, true]) {
        ctx.globalAlpha = strong ? .65 : .26;
        ctx.strokeStyle = color('--muted','#596661');
        ctx.setLineDash(strong ? [4,3] : []);
        ctx.beginPath();
        markers.forEach((value, t) => {
          if (value !== strong || t < start || t > end) return;
          ctx.moveTo(x(t), TOP); ctx.lineTo(x(t), BOTTOM);
        });
        ctx.stroke();
      }
      ctx.globalAlpha = 1; ctx.setLineDash([]);
      ctx.strokeStyle = ctx.fillStyle = channel.id === 'heartRate' ? color('--physio-hr','#247a68') : color('--physio-rr','#456ca0');
      ctx.lineWidth = 2; ctx.beginPath();
      for (let i = first; i < last; i++) {
        const row = series[i];
        if (row.connectsPrevious && i > first) ctx.lineTo(x(row.tMs), y(row.bpm));
        else ctx.moveTo(x(row.tMs), y(row.bpm));
      }
      ctx.stroke();
      for (let i = lo; i < hi; i++) {
        if (hi - lo > 1000 && (series[i].connectsPrevious || series[i + 1]?.connectsPrevious)) continue;
        ctx.fillRect(x(series[i].tMs) - 1, y(series[i].bpm) - 1, 2, 2);
      }
      ctx.restore();
      ctx.fillStyle = color('--muted','#596661');
      ctx.textAlign = 'right';
      for (let i = 0; channel.available && i <= 4; i++) {
        const value = low + (high - low) * i / 4;
        ctx.fillText(fmt(value, 1), LEFT - 8, y(value) + 4);
      }
      if (!channel.available) {
        ctx.textAlign = 'left';
        ctx.fillText(empty, LEFT + 8, BOTTOM / 2);
      }
      for (let i = 0; i <= 4; i++) {
        const t = start + (end - start) * i / 4;
        ctx.textAlign = i === 0 ? 'left' : i === 4 ? 'right' : 'center';
        ctx.fillText(fmt(t / 1000, end - start < 1000 ? 3 : 1), x(t), HEIGHT - 8);
      }
    }
    function render() {
      const profile = heart?.profiles.find(item => item.id === selected);
      channels = [
        { id:'heartRate', key:'hr', label:hrLabel, available:hasHeart, rows:profile?.rows || [], method:heart?.methodVersion, truncated:heart?.truncated,
          unit:'beats/min', displayUnit:tr('уд/мин','bpm') },
        { id:'respiration', key:'rr', label:rrLabel, available:hasBreath, rows:breath?.rows || [], method:breath?.methodVersion, truncated:breath?.truncated,
          unit:'breaths/min', displayUnit:tr('дых/мин','breaths/min') }
      ].map(ch => ({ ...ch, gaps: math.attributedGaps(ch.rows, start, end, known(ch.id), ch.key === 'hr' && hasHeart && profile
        ? math.rejectedEdges(heart.profiles[0].rows, profile, start, end) : []) }));
      const styles = global.getComputedStyle(host);
      channels.forEach(ch => paint(target(host, ch.key), ch, styles));
      const rangeDuration = end - start;
      const coverageText = observed => `${duration(observed)} / ${duration(rangeDuration)} · ${percent(100 * observed / rangeDuration)}`;
      target(host, 'coverage').innerHTML = `<div class="physio-explorer-coverage">${channels.map(ch => {
        const observed = ch.available ? math.covered(ch.rows, start, end) : null;
        const count = ch.available ? math.lowerBound(ch.rows, end) - math.lowerBound(ch.rows, start) : null;
        return `<div data-physio-coverage-channel="${ch.key}" class="${ch.key}">
          <strong>${ch.label} · ${tr('Покрытие среза','Slice coverage')}</strong>
          <span>${observed === null ? empty : esc(coverageText(observed))}</span>
          ${count === null ? '' : `<small>${count} ${tr('оценок','estimates')}</small>`}
        </div>`;
      }).join('')}</div>`;
      const allCount = heart ? math.slice(heart.profiles[0].rows, start, end).length : 0;
      target(host, 'profiles').innerHTML = !hasHeart ? '' : `<h4>${tr('Три профиля ЧСС на выбранном интервале','All three HR profiles in the selected interval')}</h4>
        <div class="physio-explorer-profiles">${heart.profiles.map((item, index) => {
          const observed = math.covered(item.rows, start, end);
          const coverage = 100 * observed / rangeDuration;
          const count = math.slice(item.rows, start, end).length;
          return `<div data-physio-profile-card="${item.id}" ${item.id === selected ? 'class="is-selected"' : ''}>
            <strong>${profileNames[index]}</strong><span>${esc(coverageText(observed))}</span>
            <small>${count} / ${allCount} ${tr('оценок','estimates')}</small>
            <meter min="0" max="100" value="${coverage}" aria-label="${profileNames[index]} · ${tr('Покрытие','Coverage')}"></meter>
          </div>`;
        }).join('')}</div>`;
      target(host, 'gaps').innerHTML = `<div class="physio-explorer-reasons">${channels.map(ch => {
        const duration = new Map();
        for (const gap of ch.gaps) duration.set(gap.reason, (duration.get(gap.reason) || 0) + gap.endMs - gap.startMs);
        const info = [...duration].sort((a,b) => b[1] - a[1]).map(([reason, ms]) =>
          `<li><span class="physio-reason-dot ${gapTone[reason] || 'unknown'}"></span>${names[reason]}: <strong>${esc(durationText(ms, tr, fmt))}</strong></li>`).join('');
        return `<div><h4>${ch.label}</h4><ul>${ch.available ? '' : `<li>${empty}</li>`}
          ${info || `<li>${tr('Нет разрывов','No gaps')}</li>`}</ul></div>`;
      }).join('')}</div>`;
      target(host, 'status').textContent = [heart?.truncated || breath?.truncated || intervals.truncated
        ? tr('Ряд неполный: показанное покрытие может быть занижено.','Incomplete series: coverage may be understated.') : '',
        intervals.gapLog?.truncated ? tr('Журнал причин неполный.','The gap reason log is incomplete.') : ''].filter(Boolean).join(' ');
      from.value = clock(start); to.value = clock(end);
      host.querySelectorAll('[data-physio-zoom], [data-physio-reset]').forEach(button =>
        button.setAttribute('aria-pressed', String((button.dataset.physioZoom || 'full') === zoom)));
      input.max = String(end - start);
      at = Math.max(start, Math.min(end, at));
      cursor();
      dirty = false;
    }
    host.addEventListener('toggle', event => { if (event.target === host && host.open && dirty) render(); });
    input.addEventListener('input', () => { at = start + Number(input.value); cursor(); });
    for (const panel of host.querySelectorAll('[data-physio-panel] canvas')) {
      panel.addEventListener('pointermove', event => {
        const bounds = panel.getBoundingClientRect();
        const local = (event.clientX - bounds.left) * WIDTH / bounds.width;
        at = Math.round(start + Math.max(0, Math.min(1, (local - LEFT) / (RIGHT - LEFT))) * (end - start));
        cursor();
      });
    }
    target(host, 'apply').addEventListener('click', () => {
      const a = Math.round(from.valueAsNumber * 1000), b = Math.round(to.valueAsNumber * 1000);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b > through || a >= b) {
        target(host, 'status').textContent = tr('Введите начало и конец внутри сессии; начало должно быть раньше конца.',
          'Enter a start and end within the session; start must precede end.');
        return;
      }
      start = a; end = b; zoom = 'custom'; trial.value = ''; render();
    });
    host.querySelectorAll('[data-physio-zoom]').forEach(button => button.addEventListener('click', () => {
      zoom = button.dataset.physioZoom; trial.value = '';
      ({ start, end } = math.zoomRange(through, at, Number(zoom)));
      render();
    }));
    target(host, 'reset').addEventListener('click', () => { start = 0; end = through; zoom = 'full'; trial.value = ''; render(); });
    trial.addEventListener('change', () => {
      if (!trial.value) return;
      const entry = trialEntries[Number(trial.value)];
      if (!entry) return;
      at = entry.onset; zoom = 'trial';
      ({ start, end } = entry.finish === null ? math.zoomRange(through, at, 15000)
        : { start: Math.max(0, Math.floor(at - 1000)), end: Math.min(through, Math.ceil(entry.finish + 1000)) });
      render();
    });
    target(host, 'csv').addEventListener('click', () => {
      if (dirty) render();
      const file = math.csv({ start, end, profile: selected, channels, sampleScope: intervals.sampleScope,
        incomplete: intervals.truncated, gapLogIncomplete: intervals.gapLog?.truncated });
      triggerDownload(new Blob(['\ufeff', file], { type:'text/csv;charset=utf-8' }), 'physiology-slice.csv');
    });
    const setProfile = value => {
      if (!profiles.includes(value) || selected === value) return;
      selected = value; dirty = true;
      select.value = value;
      if (host.open) render();
    };
    select.addEventListener('change', () => { setProfile(select.value); changeProfile(select.value); });
    return setProfile;
  }

  function groupHtml(tr) {
    return `<details class="physio-explorer" data-physio-matrix>
      <summary>${tr('Покрытие: участники × блоки','Coverage: participants × blocks')}</summary>
      <p>${tr('Покрытие засчитанных попыток. ЧСС зависит от профиля, дыхание — нет. «Нет данных» не равно 0%. При неполном наборе попыток указано время, вошедшее в расчёт.',
        'Coverage of accepted attempts. HR follows the profile; respiration does not. “No data” is not 0%. For partial data the time included in the calculation is shown.')}
        ${tr('Сортировка взвешена по длительности; нет данных в конце.','Sorting is weighted by duration; missing data is listed last.')}</p>
      <p data-physio-matrix-note></p>
      <div class="physio-matrix-controls physio-explorer-actions">
        <label>${tr('Блоки','Blocks')} <select data-physio-columns></select></label>
        <label>${tr('Сортировка по показанным блокам','Sort across visible blocks')} <select data-physio-sort>
          <option value="name">${tr('По участнику','By participant')}</option>
          <option value="hr">${tr('Сначала низкое покрытие ЧСС','Lowest HR coverage first')}</option>
          <option value="rr">${tr('Сначала низкое покрытие дыхания','Lowest respiration coverage first')}</option>
        </select></label>
        <button type="button" class="btn" data-physio-prev>${tr('Назад','Previous')}</button>
        <button type="button" class="btn" data-physio-next>${tr('Далее','Next')}</button>
        <span role="status" data-physio-matrix-page></span>
      </div>
      <div class="physio-matrix-scroll" tabindex="0" role="region" aria-label="${tr('Таблица покрытия по блокам','Coverage table by block')}" data-physio-matrix-table></div>
    </details>`;
  }

  function bindGroup(host, coverage, { tr, escapeHtml: esc, formatMetricNumber: fmt, blockName, initial }) {
    if (!host || !coverage?.entries?.length) return null;
    const people = [...new Set(coverage.entries.map(item => item.participantId))];
    const blocks = [...new Set(coverage.entries.map(item => item.blockId))];
    const map = new Map(coverage.entries.map(cell => [JSON.stringify([cell.participantId, cell.blockId]), cell]));
    const columns = target(host, 'columns'), sort = target(host, 'sort'), previous = target(host, 'prev'), next = target(host, 'next');
    const table = target(host, 'matrix-table');
    const pageRows = 24, pageCols = 6;
    let selected = profiles.includes(initial) ? initial : 'all', page = 0;
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const get = (person, block) => map.get(JSON.stringify([person, block]));
    const duration = ms => durationText(ms, tr, fmt);
    for (let i = 0; i < blocks.length; i += pageCols) {
      columns.add(new Option(`${i + 1}–${Math.min(i + pageCols, blocks.length)} / ${blocks.length}`, String(i)));
    }
    target(host, 'matrix-note').textContent = coverage.truncated
      ? tr('Показана только часть ячеек в большой выборке. Уточните фильтры для полного просмотра.',
          'Only some cells are shown for this large selection. Narrow the filters to see all cells.') : '';
    function render() {
      const col = Number(columns.value), visible = blocks.slice(col, col + pageCols);
      const sorted = people.map(person => [person, sort.value === 'name' ? 0 : math.coverageOrder(visible.map(block => {
        const entry = get(person, block);
        return sort.value === 'hr' ? entry?.heartRate?.[selected] : entry?.respiration;
      }))]).sort((a,b) => a[1] - b[1] || collator.compare(a[0], b[0]));
      const members = sorted.slice(page, page + pageRows).map(([person]) => person);
      const cell = (item, channel, label, total, mixed) => {
        const available = Number.isFinite(item?.percent) && item.percent >= 0 && item.percent <= 100;
        const exact = available && Number.isFinite(item.observedMs) && item.observedMs >= 0
          && item.measuredDurationMs > 0 && item.observedMs <= item.measuredDurationMs;
        const value = exact ? 100 * item.observedMs / item.measuredDurationMs : item?.percent;
        return `<div class="physio-matrix-channel ${channel}${available ? '' : ' is-missing'}" data-physio-matrix-${channel}>
          <span>${label} <strong>${available ? esc(percentText(value, fmt)) : mixed
            ? tr('Разные методы или условия записи','Mixed methods or capture scopes') : tr('Нет данных','No data')}</strong></span>
          ${available ? `<meter min="0" max="100" value="${value}" aria-label="${label} · ${tr('Покрытие','Coverage')}"></meter>` : '<i aria-hidden="true"></i>'}
          ${exact ? `<small>${esc(duration(item.observedMs) + ' / ' + duration(item.measuredDurationMs))}</small>` : ''}
          ${available && item.partial ? `<small class="physio-matrix-partial">${tr('Часть попыток','Partial attempts')}${total > 0 ? ': ' + esc(duration(item.measuredDurationMs) + ' / ' + duration(total)) : ''}</small>` : ''}
        </div>`;
      };
      table.innerHTML = `<table>
        <thead><tr><th scope="col">${tr('Участник','Participant')}</th>${visible.map(block => `<th scope="col">${esc(blockName(block))}</th>`).join('')}</tr></thead>
        <tbody>${members.map(person => `<tr><th scope="row">${esc(person)}</th>${visible.map(block => {
          const value = get(person, block);
          const hr = value?.heartRate?.[selected];
          const rr = value?.respiration;
          return `<td>${cell(hr, 'hr', tr('ЧСС','HR'), value?.durationMs, value?.mixedChannels?.includes('heartRate'))}
            ${cell(rr, 'rr', tr('Дыхание','Respiration'), value?.durationMs, value?.mixedChannels?.includes('respiration'))}</td>`;
        }).join('')}</tr>`).join('')}</tbody></table>`;
      previous.disabled = page === 0;
      next.disabled = page + pageRows >= people.length;
      target(host, 'matrix-page').textContent = `${page + 1}–${Math.min(page + pageRows, people.length)} / ${people.length} ${tr('участников','participants')}`;
    }
    const resetPage = () => { page = 0; table.scrollTop = 0; render(); };
    columns.addEventListener('change', () => { table.scrollLeft = 0; resetPage(); });
    sort.addEventListener('change', resetPage);
    const turnPage = (delta, button, other) => {
      if (button.disabled) return;
      const hadFocus = document.activeElement === button;
      page += delta * pageRows;
      table.scrollTop = 0;
      render();
      if (hadFocus && button.disabled) (other.disabled ? table : other).focus();
    };
    previous.addEventListener('click', () => turnPage(-1, previous, next));
    next.addEventListener('click', () => turnPage(1, next, previous));
    render();
    return value => { if (selected !== value) { selected = value; if (sort.value === 'hr') resetPage(); else render(); } };
  }
  global.ResearcherPhysiologyExplorer = { html, bind, groupHtml, bindGroup, durationText, percentText };
})(window);
