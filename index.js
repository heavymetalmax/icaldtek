const ical = require('ical-generator').default;
const fs = require('fs');
const https = require('https');
const { execSync } = require('child_process');

// Джерело даних: публічне дзеркало графіків ДТЕК Київська область (оновлюється ~кожні 5 хв).
// Сам сайт dtek-krem.com.ua закритий Imperva Incapsula + hCaptcha, тому браузерний
// скрапінг більше не працює (і не потрібен).
const MIRROR_URL = 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/kyiv-region.json';

function fetchJson(url, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'icaldtek/2.0 (+https://github.com/heavymetalmax/icaldtek)',
        'Accept': 'application/json'
      }
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode + ' від ' + url));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error('Некоректний JSON з ' + url + ': ' + e.message));
        }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Таймаут запиту до ' + url)));
    req.on('error', reject);
  });
}

// Читаємо конфіг
let config;
try {
  config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
} catch (error) {
  console.error('❌ Помилка при читанні config.json:', error.message);
  config = {
    addresses: [{
      id: 'default', name: 'Адреса', city: 'с. Гора', street: 'вул. Мостова', house: '21', queue: 'GPV5.1', filename: 'dtek.ics'
    }]
  };
}

const addresses = config.addresses || [{ id: 'default', name: 'Адреса', ...config.address, filename: 'dtek.ics' }];

console.log('📋 Знайдено ' + addresses.length + ' адрес(и):');
addresses.forEach((addr, i) => {
  console.log('   ' + (i + 1) + '. ' + addr.name + ': ' + addr.city + ', ' + addr.street + ', ' + addr.house + ' → ' + addr.filename + (addr.queue ? ' (' + addr.queue + ')' : ' (queue НЕ ВКАЗАНО)'));
});
console.log('');

// Перетворюємо fact дзеркала у структуру, яку очікує generateCalendar().
// Дзеркало не містить адресних даних (поточне відключення, причина, start/end),
// тому infoBlockText/infoBlockType/currentOutage лишаються порожніми.
function buildOutageData(fact, queue) {
  const outageData = { schedules: [], infoBlockType: null, infoBlockText: null, updateTime: null, currentOutage: null };

  const updateMatch = typeof fact.update === 'string' ? fact.update.match(/(\d{1,2}):(\d{2})/) : null;
  if (updateMatch) {
    outageData.updateTime = String(updateMatch[1]).padStart(2, '0') + ':' + updateMatch[2];
  }

  if (fact.data) {
    Object.entries(fact.data).forEach(([dayTimestamp, dayData]) => {
      if (!dayData || !dayData[queue]) return;
      const schedule = [];
      Object.entries(dayData[queue]).forEach(([hour, status]) => {
        let cellStatus = 'light';
        if (status === 'no' || status === 'maybe') cellStatus = 'no-light';
        else if (status === 'first' || status === 'mfirst') cellStatus = 'no-light-first-half';
        else if (status === 'second' || status === 'msecond') cellStatus = 'no-light-second-half';
        schedule.push({ hour: parseInt(hour), status: cellStatus });
      });
      schedule.sort((a, b) => a.hour - b.hour);
      if (schedule.length > 0) {
        outageData.schedules.push({ dayTimestamp: parseInt(dayTimestamp), schedule });
      }
    });
  }

  return outageData;
}

// Генеруємо календар
function generateCalendar(address, outageData, regionalEmergency, modalText, kyivCheckTime) {
  const cal = ical({ name: '⚡️' + address.name, timezone: 'Europe/Kyiv' });

  // Час оновлення з адресного інфовікна (updateTimestamp API) — показуємо в заголовку кожної події
  const updateTimeStr = outageData.updateTime ? '⟲ ' + outageData.updateTime : '';

  // Джерела не змішуємо: аварійні — лише з адресного інфовікна (API),
  // екстрені — лише зі стартового інфовікна (вже з урахуванням району адреси).
  const isAccident = outageData.infoBlockType === 'accident';
  const isEmergency = !!regionalEmergency;

  // Нотатки: повні тексти обох інфовікон підписаними блоками —
  // для ручної перевірки автоматичної класифікації.
  const notesBlocks = [];
  if (outageData.infoBlockText) {
    notesBlocks.push(
      'Повідомлення за адресою' +
      (outageData.updateTime ? ' (оновлено ' + outageData.updateTime + ')' : '') +
      ':\n' + outageData.infoBlockText.trim()
    );
  }
  if (modalText) {
    notesBlocks.push(
      'Загальне повідомлення ДТЕК (перевірено ' + kyivCheckTime + '):\n' + modalText.trim()
    );
  }
  const extraNotes = notesBlocks.length ? '\n\n' + notesBlocks.join('\n\n') : '';

  // Опис події
  const defaultDescription = 'Електроенергія має бути в наявності.';
  const defaultOutageDescription = 'Відключення за графіком.';
  
  const allEvents = [];
  
  // Обробляємо графік з розділенням подій по 00:00
  outageData.schedules.forEach(sched => {
    const utcDate = new Date(sched.dayTimestamp * 1000);
    const kyivDateStr = utcDate.toLocaleString('en-US', { timeZone: 'Europe/Kyiv' });
    const kyivDate = new Date(kyivDateStr);
    const year = kyivDate.getFullYear(), month = kyivDate.getMonth(), day = kyivDate.getDate();

    // Збираємо відрізки без світла
    const outageSegments = [];
    for (const slot of sched.schedule) {
      const hour = slot.hour;
      if (slot.status === 'no-light') {
        outageSegments.push({ start: (hour - 1) * 60, end: hour * 60 });
      } else if (slot.status === 'no-light-first-half') {
        outageSegments.push({ start: (hour - 1) * 60, end: (hour - 1) * 60 + 30 });
      } else if (slot.status === 'no-light-second-half') {
        outageSegments.push({ start: (hour - 1) * 60 + 30, end: hour * 60 });
      }
    }

    // Об'єднуємо сусідні відрізки
    const merged = [];
    for (const seg of outageSegments.sort((a, b) => a.start - b.start)) {
      if (merged.length === 0) {
        merged.push({ ...seg });
      } else {
        const last = merged[merged.length - 1];
        if (seg.start <= last.end) {
          last.end = Math.max(last.end, seg.end);
        } else {
          merged.push({ ...seg });
        }
      }
    }

    // Створюємо події з розділенням по 00:00
    for (const seg of merged) {
      let startH = Math.floor(seg.start / 60), startM = seg.start % 60;
      let endH = Math.floor(seg.end / 60), endM = seg.end % 60;
      let eventStart = new Date(year, month, day, startH, startM);
      let eventEnd = new Date(year, month, day, endH, endM);

      // Якщо подія закінчується після 00:00 наступного дня, розбиваємо її
      if (eventEnd.getDate() !== eventStart.getDate() || eventEnd.getHours() === 0 && eventEnd.getMinutes() === 0 && eventEnd > eventStart) {
        // Кінець події після 00:00 наступного дня або рівно о 00:00
        const midnight = new Date(eventStart.getFullYear(), eventStart.getMonth(), eventStart.getDate() + 1, 0, 0, 0);
        if (eventEnd > midnight) {
          // Перша частина: до 00:00
          allEvents.push({
            start: eventStart,
            end: midnight,
            summary: '○ off',
            description: defaultOutageDescription,
            isOutage: true
          });
          // Друга частина: після 00:00
          allEvents.push({
            start: midnight,
            end: eventEnd,
            summary: '○ off',
            description: defaultOutageDescription,
            isOutage: true
          });
        } else {
          // Якщо подія закінчується рівно о 00:00 наступного дня
          allEvents.push({
            start: eventStart,
            end: midnight,
            summary: '○ off',
            description: defaultOutageDescription,
            isOutage: true
          });
        }
      } else {
        // Звичайна подія в межах дня
        allEvents.push({
          start: eventStart,
          end: eventEnd,
            summary: '○ off',
          description: defaultOutageDescription,
          isOutage: true
        });
      }
    }

    // Створюємо події "on" між відключеннями
    const onSegments = [];
    let previousEnd = 0;
    for (const seg of merged) {
      if (seg.start > previousEnd) {
        onSegments.push({ start: previousEnd, end: seg.start });
      }
      previousEnd = seg.end;
    }
    if (previousEnd < 1440) {
      onSegments.push({ start: previousEnd, end: 1440 });
    }

    // Створюємо події on з розділенням по 00:00
    for (const seg of onSegments) {
      let startH = Math.floor(seg.start / 60), startM = seg.start % 60;
      let endH = Math.floor(seg.end / 60), endM = seg.end % 60;
      let eventStart = new Date(year, month, day, startH, startM);
      let eventEnd = new Date(year, month, day, endH, endM);

      // Якщо подія закінчується після 00:00 наступного дня, розбиваємо її
      if (eventEnd.getDate() !== eventStart.getDate() || eventEnd.getHours() === 0 && eventEnd.getMinutes() === 0 && eventEnd > eventStart) {
        const midnight = new Date(eventStart.getFullYear(), eventStart.getMonth(), eventStart.getDate() + 1, 0, 0, 0);
        if (eventEnd > midnight) {
          // Перша частина: до 00:00
          allEvents.push({
            start: eventStart,
            end: midnight,
            summary: '● on',
            description: defaultDescription,
            isOutage: false
          });
          // Друга частина: після 00:00
          allEvents.push({
            start: midnight,
            end: eventEnd,
            summary: '● on',
            description: defaultDescription,
            isOutage: false
          });
        } else {
          // Якщо подія закінчується рівно о 00:00 наступного дня
          allEvents.push({
            start: eventStart,
            end: midnight,
            summary: '● on',
            description: defaultDescription,
            isOutage: false
          });
        }
      } else {
        // Звичайна подія в межах дня
        allEvents.push({
          start: eventStart,
          end: eventEnd,
            summary: '● on',
          description: defaultDescription,
          isOutage: false
        });
      }
    }
  });
  
  // Сортуємо
  allEvents.sort((a, b) => a.start - b.start);
  
  // Видаляємо накладання подій (об'єднуємо перетинаючіся)
  const mergedEvents = [];
  for (const event of allEvents) {
    if (mergedEvents.length === 0) {
      mergedEvents.push({ ...event });
    } else {
      const last = mergedEvents[mergedEvents.length - 1];
      // Якщо події перетинаються або стикаються і того ж типу
      if (event.start <= last.end && event.isOutage === last.isOutage) {
        // Об'єднуємо: розширюємо кінець останньої події
        if (event.end > last.end) {
          last.end = event.end;
        }
        // Зберігаємо wasAdjusted якщо будь-яка з подій була скоригована
        if (event.wasAdjusted) last.wasAdjusted = true;
      } else {
        mergedEvents.push({ ...event });
      }
    }
  }
  
  // Замінюємо allEvents на об'єднані
  allEvents.length = 0;
  allEvents.push(...mergedEvents);
  
  // Видалено: Коригування часу відключення згідно start_date/end_date з API (події формуються виключно з outageData.schedules)
  
  // Додаємо всі події в календар з нагадуванням за 30 хв
  // Використовуємо київський час для порівняння
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Kyiv' }));
  allEvents.forEach(event => {
    // Пропускаємо минулі події (не додаємо в календар)
    if (event.end <= now) {
      return;
    }
    
    // Заголовок: одна іконка на початку + стан + час оновлення з адресного інфовікна.
    // Попереджувальний знак ЗАМІНЮЄ стандартний: 🚨 — аварійне за адресою,
    // ⚠️ — екстрені в нашому районі (зі стартового вікна); без попереджень — ⚡️ on / 🚫 off.
    let eventSummary;
    const warnIcon = isAccident ? '🚨' : isEmergency ? '⚠️' : null;
    if (event.isOutage) {
      eventSummary = (warnIcon || '🚫') + ' OFF';
    } else {
      eventSummary = (warnIcon || '⚡️') + ' ON';
    }
    if (updateTimeStr) eventSummary += ' ' + updateTimeStr;

    // Нотатки: стандартний опис + повні тексти інфовікон
    const eventDescription = event.description + extraNotes;

    console.log('[DIAG]', address.filename, '{ accident:', isAccident, ', emergency:', isEmergency, ', eventSummary:', eventSummary, '}');
    // Стабільний UID: адреса + час початку + тип події (не залежить від запуску/часового поясу хоста).
    // Так підписані календарі оновлюють події, а не плодять дублікати.
    const pad2 = (n) => String(n).padStart(2, '0');
    const uidStamp = event.start.getFullYear() + pad2(event.start.getMonth() + 1) + pad2(event.start.getDate()) +
      'T' + pad2(event.start.getHours()) + pad2(event.start.getMinutes());
    const uid = (address.id || address.filename.replace(/\.ics$/, '')) + '-' + uidStamp + '-' + (event.isOutage ? 'off' : 'on') + '@icaldtek';
    cal.createEvent({
      id: uid,
      start: event.start,
      end: event.end,
      summary: eventSummary,
      description: eventDescription,
      timezone: 'Europe/Kyiv',
      alarms: [{ type: 'display', trigger: 15 * 60 }]
    });
  });
  
  return { cal, outageCount: allEvents.length };
}

// Стеми назв районів для визначення області дії регіонального оголошення
const DISTRICT_STEMS = ['бориспіль', 'бучанськ', 'обухів', 'фастів', 'бровар', 'вишгород', 'білоцерків', 'васильків'];

// Екстрені відключення — лише зі стартового інфовікна.
// Аналізуємо по реченнях: стан прив'язуємо до твердження й районів у ньому.
// Речення без районів успадковує райони попереднього ("Тут графіки не діють");
// "в інших районах ..." — доповнення до названих. Заперечення ("скасовано",
// "не застосовуються") і непідтверджені формулювання ("можливі") — НЕ emergency.
// Оголошення лише про інші райони — не наше. Неоднозначність -> false.
function isEmergencyForAddress(alertText, districtStem) {
  if (!alertText) return false;
  const sentences = alertText.toLowerCase().split(/[.\n!;]+/).map(s => s.trim()).filter(Boolean);
  let lastDistricts = [];
  for (const sRaw of sentences) {
    // Прохання "уникнути екстрених відключень" - не оголошення про екстрені.
    const s = sRaw.replace(/(уникн\S*|запоб\S*|не допуст\S*|щоб не)\s+екстрен\S*/g, '');
    const districts = DISTRICT_STEMS.filter(stem => s.includes(stem));
    const isComplement = s.includes('інших районах') || s.includes('решті районів');
    const negated = /(скасов|відмінен|не застосов|не ввод|не оголош|можлив)/.test(s);
    const scheduleDead = /графік[а-яіїєґ]*\s+не\s+ді[ює]/.test(s);
    const noPower = s.includes('відсутнє електропостачання') || s.includes('відсутня електроенергія');
    const scheduleAlive = /графік[а-яіїєґ]*\s+ді[ює]|діють\s+графік/.test(s) && !scheduleDead;
    const emergencyClaim = !negated && !scheduleAlive &&
      (s.includes('екстрен') || scheduleDead || noPower);
    if (!emergencyClaim) {
      if (districts.length > 0) lastDistricts = districts;
      continue;
    }
    // Область дії твердження
    let includesStem;
    if (districts.length > 0) {
      lastDistricts = districts;
      includesStem = districtStem ? districts.includes(districtStem) : true;
    } else if (isComplement) {
      includesStem = districtStem ? !lastDistricts.includes(districtStem) : true;
    } else if (lastDistricts.length > 0) {
      includesStem = districtStem ? lastDistricts.includes(districtStem) : true;
    } else {
      includesStem = true; // глобальне твердження без уточнення районів
    }
    if (includesStem) return true;
  }
  return false;
}

// Головна функція
(async () => {
  console.log('🚀 Запуск (джерело: дзеркало outage-data-ua)...');

  try {
    const mirror = await fetchJson(MIRROR_URL);
    const lastUpdatedMs = Date.parse(mirror.lastUpdated);
    // Увага: lastUpdated у дзеркалі змінюється лише коли змінився вміст графіка,
    // а не на кожному опитуванні. Тому старіння lastUpdated НЕ є помилкою:
    // графік може бути незмінним годинами. Валідність визначає lastUpdateStatus.
    if (!Number.isFinite(lastUpdatedMs)) {
      throw new Error('У дзеркалі немає коректного lastUpdated');
    }
    const ageMinutes = Math.round((Date.now() - lastUpdatedMs) / 60000);
    console.log('🕒 Дзеркало оновлено: ' + mirror.lastUpdated + ' (' + ageMinutes + ' хв тому)');
    if (mirror.lastUpdateStatus && mirror.lastUpdateStatus.ok === false) {
      throw new Error('Останнє оновлення дзеркала неуспішне: ' + JSON.stringify(mirror.lastUpdateStatus));
    }

    const attentionText = mirror.attention && mirror.attention.text ? String(mirror.attention.text).trim() : null;
    const mirrorEmergency = !!(mirror.meta && mirror.meta.emergency);
    if (attentionText) console.log('📢 Загальне повідомлення: ' + attentionText);

    const fact = mirror.fact || {};
    const kyivCheckTime = new Date().toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' });
    const generatedFiles = [];
    let missingQueue = false;

    for (const address of addresses) {
      console.log('📍 ' + address.name + ' (' + address.city + ', ' + address.street + ', ' + address.house + ')');

      if (!address.queue) {
        console.error('   ❌ Не вказано "queue" у config.json: дзеркало не має адресних даних, чергу треба задати явно');
        missingQueue = true;
        continue;
      }

      const outageData = buildOutageData(fact, address.queue);
      // У заголовку подій показуємо час оновлення даних (⟲ HH:MM). У дзеркалі
      // fact.update порожній, тож беремо час останньої зміни даних із lastUpdated.
      if (!outageData.updateTime && Number.isFinite(lastUpdatedMs)) {
        outageData.updateTime = new Date(lastUpdatedMs).toLocaleTimeString('uk-UA', {
          timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit'
        });
      }
      console.log('   ⚡ Черга: ' + address.queue + ' | днів у графіку: ' + outageData.schedules.length);
      outageData.schedules.forEach((sched, idx) => {
        const date = new Date(sched.dayTimestamp * 1000);
        const hoursOff = sched.schedule.filter(s => s.status !== 'light').length;
        console.log('      ' + (idx + 1) + '. ' + date.toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' }) + ': ' + hoursOff + ' год без світла');
      });

      const regionalEmergency = mirrorEmergency || isEmergencyForAddress(attentionText, address.districtStem);
      console.log('   🛠️ Екстрені для ' + address.filename + ':', regionalEmergency);

      const { cal, outageCount } = generateCalendar(address, outageData, regionalEmergency, attentionText, kyivCheckTime);

      // Не записуємо порожній календар
      if (outageCount === 0) {
        console.log('   ⚠️ Порожній календар - пропускаємо запис ' + address.filename + '\n');
        continue;
      }

      fs.writeFileSync(address.filename, cal.toString());
      generatedFiles.push(address.filename);
      console.log('   ✅ ' + address.filename + ' (' + outageCount + ' подій)\n');
    }

    // Автоматичний коміт/пуш згенерованих файлів (запускається тільки коли
    // скрипт працює в CI або якщо встановлено змінну оточення AUTO_PUSH=true).
    // Коміт містить [skip ci], щоб уникнути циклів повторного тригеру workflow.
    const shouldAutoPush = process.env.GITHUB_ACTIONS === 'true' || process.env.CI === 'true' || process.env.AUTO_PUSH === 'true';
    if (shouldAutoPush) {
      if (generatedFiles.length === 0) {
        console.log('🧾 Немає згенерованих файлів для запису в git.');
      } else {
        console.log('🗂️  Підготовка до git commit/push для файлів:', generatedFiles.join(', '));
        try {
          execSync('git add ' + generatedFiles.join(' '), { stdio: 'inherit' });
        } catch (e) {
          console.log('   ⚠️ Помилка при git add (ігноруємо):', e.message);
        }

        let hasChanges = false;
        try {
          execSync('git diff --staged --quiet');
        } catch (e) {
          hasChanges = true;
        }

        if (hasChanges) {
          execSync('git config user.name "github-actions[bot]"');
          execSync('git config user.email "github-actions[bot]@users.noreply.github.com"');
          execSync('git commit -m "chore(ci): update generated calendars [skip ci]"', { stdio: 'inherit' });

          if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY) {
            const remoteUrl = `https://x-access-token:${process.env.GITHUB_TOKEN}@github.com/${process.env.GITHUB_REPOSITORY}.git`;
            execSync(`git remote set-url origin "${remoteUrl}"`);
          }
          // Пуш може відхилитись, якщо паралельно встиг написати хтось інший
          // (напр., ручний запуск під час планового) — перебазуємось і пробуємо ще раз.
          try {
            execSync('git push origin HEAD:main', { stdio: 'inherit' });
          } catch (pushErr) {
            console.log('   ⚠️ Push відхилено, робимо git pull --rebase і повторюємо:', pushErr.message);
            execSync('git pull --rebase origin main', { stdio: 'inherit' });
            execSync('git push origin HEAD:main', { stdio: 'inherit' });
          }
          console.log('✅ Зміни в календарях закомічені та запушені.');
        } else {
          console.log('🧘 Немає змін для коміту.');
        }
      }
    } else {
      console.log('🧘 Автопуш вимкнено (щоб увімкнути, встановіть AUTO_PUSH=true або запускайте в CI).');
    }

    if (missingQueue) {
      console.error('❌ Є адреси без "queue" у config.json — вони пропущені.');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error('❌ Помилка:', error.message);
    process.exitCode = 1;
  }
})();
