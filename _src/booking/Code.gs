/**
 * ФинПроект-1 — запись на консультацию по Google Календарю.
 * Веб-приложение Google Apps Script (выполняется от имени владельца календаря).
 *
 * GET  ?action=slots            → свободные окна: 2 в ближайший рабочий день и 2 в следующий
 * POST {action:'book', ...}     → создаёт встречу в календаре (тело запроса — JSON как text/plain)
 *
 * Настройки ниже. После изменения: Развернуть → Управление развертываниями → новая версия.
 */
var CFG = {
  OWNER_TZ: 'Asia/Shanghai',        // часовой пояс владельца календаря (Гуанчжоу, UTC+8)
  CLIENT_TZ: 'Europe/Moscow',       // в каком времени показываем окна клиенту
  WORK_FROM: 10, WORK_TO: 18,       // окно записи по МОСКВЕ (часы): 10:00–18:00 МСК = 15:00–23:00 в Китае
  WORK_DAYS: [1, 2, 3, 4, 5],       // пн–пт (по Москве)
  // Постоянно занятые интервалы по времени ВЛАДЕЛЬЦА (Китай): день недели 0=вс…6=сб, часы с–по
  BLOCKED: [{ dow: 3, from: 16, to: 20 }, { dow: 5, from: 16, to: 20 }],  // ср и пт 16–20 — секция сына
  DURATION_MIN: 30,                 // длительность встречи
  BUFFER_MIN: 15,                   // зазор до и после других событий
  LEAD_TIME_MIN: 90,                // не раньше чем через 1,5 часа от текущего момента
  SLOTS_PER_DAY: 2, DAYS: 2,        // 2 окна в первый день и 2 во второй
  MIN_GAP_MIN: 120,                 // второе окно дня — минимум через 2 часа после первого (если возможно)
  ZOOM_LINK: '',                    // постоянная ссылка Zoom (если пусто — ссылку пришлём отдельно)
  EXTRA_CALENDARS: ['olga.glavnoe@gmail.com'],  // доп. календари, занятость в которых тоже учитывается
  INVITE_EXTRA: true,               // приглашать доп. календари на встречу (чтобы запись была видна и там)
  LEADS_SHEET_ID: '1v0VNZxWazkyeotblPkx2wjV3RPZMJqHO8z7fXGFODkQ',  // таблица «заявки с сайта и источники»
  NOTIFY_EMAIL: '',                 // куда слать письмо о новой записи (пусто — на почту владельца)
  TITLE: 'Консультация ФинПроект-1'
};

function doGet(e) {
  var a = (e && e.parameter && e.parameter.action) || 'slots';
  if (a === 'slots') return json_({ ok: true, tz: CFG.CLIENT_TZ, days: findSlots_() });
  return json_({ ok: false, error: 'unknown action' });
}

function doPost(e) {
  if (e && e.parameter && e.parameter.tg) return tgWebhook_(e);
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var d = JSON.parse(e.postData.contents || '{}');
    if (d.action === 'hit') { logHit_(d); return json_({ ok: true }); }
    if (d.action === 'lead') { var id = logLead_(d); return json_({ ok: true, id: id, bot: tgBotName_() }); }
    if (d.action !== 'book') return json_({ ok: false, error: 'unknown action' });
    return json_(bookSlot_(d));
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally { lock.releaseLock(); }
}

/* Создаёт встречу в календаре. Возвращает {ok, when, zoom} или {ok:false, error, days}. */
function bookSlot_(d) {
    var start = new Date(d.start);
    if (isNaN(start) || !d.name || !d.phone) return { ok: false, error: 'bad request' };
    var end = new Date(start.getTime() + CFG.DURATION_MIN * 60000);
    if (!isFree_(start, end)) return { ok: false, error: 'busy', days: findSlots_() };
    var desc = [
      'Клиент: ' + clean_(d.name), 'Телефон: ' + clean_(d.phone),
      d.email ? 'E-mail: ' + clean_(d.email) : '',
      d.niche ? 'Ниша: ' + clean_(d.niche) : '', d.turnover ? 'Оборот: ' + clean_(d.turnover) : '',
      d.tasks ? 'Задачи: ' + clean_(d.tasks) : '', d.source ? 'Источник: ' + clean_(d.source) : '',
      CFG.ZOOM_LINK ? 'Zoom: ' + CFG.ZOOM_LINK : 'Zoom: ссылку отправить клиенту'
    ].filter(String).join('\n');
    var opts = { description: desc, location: CFG.ZOOM_LINK || 'Zoom' };
    var guests = [];
    if (d.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email)) guests.push(String(d.email).trim());
    if (CFG.INVITE_EXTRA) guests = guests.concat(CFG.EXTRA_CALENDARS);
    if (guests.length) { opts.guests = guests.join(','); opts.sendInvites = true; }
    var ev = CalendarApp.getDefaultCalendar().createEvent(CFG.TITLE + ' — ' + clean_(d.name), start, end, opts);
    ev.addPopupReminder(15);
    var when = Utilities.formatDate(start, CFG.CLIENT_TZ, 'dd.MM.yyyy HH:mm') + ' МСК (' +
               Utilities.formatDate(start, CFG.OWNER_TZ, 'HH:mm') + ' по Китаю)';
    MailApp.sendEmail(CFG.NOTIFY_EMAIL || Session.getEffectiveUser().getEmail(),
      'Новая запись на консультацию: ' + clean_(d.name) + ', ' + when, desc + '\n\nВремя: ' + when);
    try { markBooked_(d.phone, Utilities.formatDate(start, CFG.CLIENT_TZ, 'dd.MM.yyyy HH:mm')); } catch (x) {}
    return { ok: true, when: Utilities.formatDate(start, CFG.CLIENT_TZ, 'dd.MM HH:mm'), zoom: !!CFG.ZOOM_LINK };
}

/* ---------- журнал заявок ---------- */
function leadsSheet_() { return SpreadsheetApp.openById(CFG.LEADS_SHEET_ID).getSheetByName('Заявки'); }
/* Обезличенный учёт посещений без cookie: страница, канал, новый визит, устройство. */
function logHit_(d) {
  var ss = SpreadsheetApp.openById(CFG.LEADS_SHEET_ID);
  var sh = ss.getSheetByName('Посещения');
  if (!sh) {
    sh = ss.insertSheet('Посещения');
    sh.appendRow(['Дата и время (МСК)', 'Дата', 'Страница', 'Название', 'Новый визит', 'Канал', 'Кампания (utm)', 'Устройство']);
    sh.setFrozenRows(1);
  }
  var now = new Date();
  var c = function (v, n) { return String(v || '').replace(/[<>=+@]/g, '').slice(0, n || 120); };
  sh.appendRow([Utilities.formatDate(now, CFG.CLIENT_TZ, 'yyyy-MM-dd HH:mm'), Utilities.formatDate(now, CFG.CLIENT_TZ, 'yyyy-MM-dd'),
    c(d.path, 200), c(d.title), d.isNew ? 'да' : '', c(d.channel), c(d.campaign), c(d.device, 20)]);
}

function logLead_(d) {
  var now = new Date();
  var dow = Number(Utilities.formatDate(now, CFG.CLIENT_TZ, 'u'));          // 1=пн
  var monday = new Date(now.getTime() - (dow - 1) * 864e5);
  var t = String(d.team_size || '');
  var target = !t ? 'не указан' : (/^(до 5M|5-20M|20-50M)$/.test(t) ? 'да' : 'нет');
  var src = d.src || {};
  var id = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
  leadsSheet_().appendRow([
    Utilities.formatDate(now, CFG.CLIENT_TZ, 'dd.MM.yyyy HH:mm'), Utilities.formatDate(monday, CFG.CLIENT_TZ, 'yyyy-MM-dd'),
    clean_(d.name || ''), "'" + clean_(d.phone || ''), clean_(d.source || ''), clean_(d.tariff || ''), clean_(d.niche || ''),
    clean_(t), target, clean_(d.tasks || ''), clean_(d.page || ''),
    clean_(src.channel || ''), clean_(src.m || ''), clean_(src.c || ''), clean_(src.land || ''), clean_(src.ref || ''), 'нет', '',
    id, '', '', '', ''
  ]);
  try { notifyLead_(d, now, t, target, src); } catch (x) { Logger.log('notify: ' + x); }
  return id;
}
/* Мгновенное уведомление о новой заявке: письмо владельцу и сообщение в Telegram-группу. */
function notifyLead_(d, now, t, target, src) {
  var FORMS = { contact: 'форма обратной связи на главной', service: 'заявка на услугу (всплывающее окно)', zapis: 'страница записи', quiz: 'квиз' };
  var lines = [
    'Новая заявка с сайта finproekt-1.ru',
    'Время: ' + Utilities.formatDate(now, CFG.CLIENT_TZ, 'dd.MM.yyyy HH:mm') + ' МСК',
    'Имя: ' + clean_(d.name || ''),
    'Телефон: ' + clean_(d.phone || ''),
    'Форма: ' + (FORMS[d.source] || clean_(d.source || '')),
    d.tariff ? 'Тариф: ' + clean_(d.tariff) : '',
    d.niche ? 'Ниша: ' + clean_(d.niche) : '',
    'Оборот: ' + (t ? clean_(t) : 'не указан') + ' (целевой: ' + target + ')',
    d.tasks ? 'Детали: ' + clean_(d.tasks) : '',
    'Источник: ' + clean_(src.channel || 'не определён') + (src.c ? ' / ' + clean_(src.c) : ''),
    'Страница заявки: ' + clean_(d.page || ''),
    '',
    'Все заявки: https://docs.google.com/spreadsheets/d/' + CFG.LEADS_SHEET_ID + '/edit'
  ].filter(function (s, i, a) { return s !== '' || i === a.length - 2; });
  var text = lines.join('\n');
  MailApp.sendEmail(CFG.NOTIFY_EMAIL || Session.getEffectiveUser().getEmail(),
    'Новая заявка с сайта: ' + clean_(d.name || '') + ', ' + clean_(d.phone || ''), text);
  var grp = tgProp_('TG_CHAT_ID');
  if (grp) tgSend_(grp, text);
}
function markBooked_(phone, when) {
  var sh = leadsSheet_(), n = sh.getLastRow(); if (n < 2) return;
  var vals = sh.getRange(2, 4, n - 1, 1).getValues(), p = String(phone).replace(/\D/g, '');
  for (var i = vals.length - 1; i >= 0; i--) {
    if (String(vals[i][0]).replace(/\D/g, '') === p) { sh.getRange(i + 2, 17, 1, 2).setValues([['да', when]]); return; }
  }
}

/* ---------- свободные окна ---------- */
function findSlots_() {
  var now = new Date(), earliest = new Date(now.getTime() + CFG.LEAD_TIME_MIN * 60000);
  var horizon = new Date(now.getTime() + 14 * 864e5);
  var busy = busy_(now, horizon), out = [];
  for (var i = 0; i < 14 && out.length < CFG.DAYS; i++) {
    var day = new Date(now.getTime() + i * 864e5);
    var ymd = Utilities.formatDate(day, CFG.CLIENT_TZ, 'yyyy-MM-dd');
    var dow = Number(Utilities.formatDate(day, CFG.CLIENT_TZ, 'u')) % 7; // 1=пн … 7=вс → 0
    if (CFG.WORK_DAYS.indexOf(dow) < 0) continue;
    var picked = [], step = 30 * 60000;
    var t = at_(ymd, CFG.WORK_FROM), stop = at_(ymd, CFG.WORK_TO);
    for (; t.getTime() + CFG.DURATION_MIN * 60000 <= stop.getTime(); t = new Date(t.getTime() + step)) {
      if (t < earliest) continue;
      var e = new Date(t.getTime() + CFG.DURATION_MIN * 60000);
      if (overlaps_(busy, t, e) || blocked_(t, e)) continue;
      if (picked.length && t - picked[picked.length - 1] < CFG.MIN_GAP_MIN * 60000) continue;
      picked.push(t); if (picked.length === CFG.SLOTS_PER_DAY) break;
    }
    if (picked.length < CFG.SLOTS_PER_DAY) { // если с зазором не хватило — берём ближайшие свободные
      for (t = at_(ymd, CFG.WORK_FROM); picked.length < CFG.SLOTS_PER_DAY && t.getTime() + CFG.DURATION_MIN * 60000 <= stop.getTime(); t = new Date(t.getTime() + step)) {
        if (t < earliest || picked.some(function (p) { return p.getTime() === t.getTime(); })) continue;
        var e2 = new Date(t.getTime() + CFG.DURATION_MIN * 60000);
        if (!overlaps_(busy, t, e2) && !blocked_(t, e2)) picked.push(t);
      }
      picked.sort(function (a, b) { return a - b; });
    }
    if (picked.length) out.push({
      date: ymd,
      label: ruLabel_(ymd, dow),
      slots: picked.map(function (p) { return { start: p.toISOString(), time: Utilities.formatDate(p, CFG.CLIENT_TZ, 'HH:mm') }; })
    });
  }
  return out;
}
function at_(ymd, hour) { // ymd + час по Москве → Date
  var p = ymd.split('-');
  var guess = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2], hour, 0, 0));
  var off = (Number(Utilities.formatDate(guess, CFG.CLIENT_TZ, 'H')) - hour);
  if (off > 12) off -= 24; if (off < -12) off += 24;
  return new Date(guess.getTime() - off * 3600000);
}
function busy_(from, to) {
  var list = [], buf = CFG.BUFFER_MIN * 60000;
  var cals = CalendarApp.getAllOwnedCalendars();
  CFG.EXTRA_CALENDARS.forEach(function (id) {
    var c = null; try { c = CalendarApp.getCalendarById(id); } catch (x) {}
    if (c) cals.push(c); else Logger.log('Нет доступа к календарю ' + id);
  });
  cals.forEach(function (cal) {
    if (cal.isHidden && cal.isHidden()) return;
    cal.getEvents(from, to).forEach(function (ev) {
      if (ev.isAllDayEvent()) return;
      try { if (ev.getTransparency && String(ev.getTransparency()) === 'TRANSPARENT') return; } catch (x) {}
      try { if (ev.getMyStatus && String(ev.getMyStatus()) === 'NO') return; } catch (x) {}
      list.push([ev.getStartTime().getTime() - buf, ev.getEndTime().getTime() + buf]);
    });
  });
  return list;
}
function overlaps_(busy, s, e) { s = s.getTime(); e = e.getTime(); return busy.some(function (b) { return s < b[1] && e > b[0]; }); }
function blocked_(s, e) { // пересекается ли [s,e) с постоянными блоками владельца
  var dow = Number(Utilities.formatDate(s, CFG.OWNER_TZ, 'u')) % 7;
  var h1 = Number(Utilities.formatDate(s, CFG.OWNER_TZ, 'H')) + Number(Utilities.formatDate(s, CFG.OWNER_TZ, 'm')) / 60;
  var h2 = h1 + (e - s) / 3600000;
  return CFG.BLOCKED.some(function (b) { return b.dow === dow && h1 < b.to && h2 > b.from; });
}
function isFree_(s, e) { if (blocked_(s, e)) return false; return !overlaps_(busy_(new Date(s.getTime() - 864e5), new Date(e.getTime() + 864e5)), s, e); }
function ruLabel_(ymd, dow) {
  var D = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
  var M = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  var p = ymd.split('-'); return D[dow] + ', ' + Number(p[2]) + ' ' + M[Number(p[1]) - 1];
}
function clean_(v) { return String(Array.isArray(v) ? v.join(', ') : v).replace(/[<>]/g, '').slice(0, 300); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/* Проверка из редактора: Выполнить → testSlots, смотреть «Журнал выполнения». */
function testCalendars() {
  CFG.EXTRA_CALENDARS.forEach(function (id) {
    var c = CalendarApp.getCalendarById(id);
    if (!c) { Logger.log(id + ': НЕТ ДОСТУПА'); return; }
    var ev = c.getEvents(new Date(), new Date(Date.now() + 14 * 864e5));
    Logger.log(id + ': событий на 2 недели — ' + ev.length + (ev[0] ? ', первое: ' + ev[0].getTitle() + ' ' + ev[0].getStartTime() : ''));
  });
}
function testSlots() { Logger.log(JSON.stringify(findSlots_(), null, 2)); }

/* ================= Telegram-бот @finproekt1_bot =================
 * Свойства скрипта (Настройки проекта → Свойства скрипта):
 *   TG_BOT_TOKEN — ключ бота от @BotFather (вносит владелец, в код не попадает);
 *   TG_CHAT_ID   — группа для уведомлений о заявках (заполняет tgSetup);
 *   TG_SECRET    — секрет адреса вебхука (создаёт tgSetup);
 *   TG_BOT_NAME  — имя бота (заполняет tgSetup).
 * Первый запуск: в редакторе выполнить tgSetup и разрешить доступ.
 * Колонки листа «Заявки»: Q записался, R время встречи, S ID заявки, T Telegram chat, U бот: статус, V бот: шаг, W бот: следующее.
 */
var TG = {
  GROUP_ID: '-5525321662',          // группа «Финпроект-1 — отчёт по сайту»
  SITE: 'https://finproekt-1.ru',
  WEBAPP: 'https://script.google.com/macros/s/AKfycbzNCECoFdxcg8TsTstI8-85IesNMw7yaIMIgB6l7BZ1P_aEgFSJqgjikNFoo_eWpnxecg/exec',
  STEPS: [3, 24, 72, 168],          // часы от «Старт» для догоняющих сообщений
  DAY_FROM: 10, DAY_TO: 20          // догоняющие сообщения отправляются только в это время по Москве
};
var TG_COL = { BOOKED: 17, WHEN: 18, ID: 19, CHAT: 20, STATUS: 21, STEP: 22, NEXT: 23 };

var TG_TEXT = {
  welcome: '{name}, здравствуйте! Это ФинПроект-1, заявку получили.\n\n' +
    'Дальше с вами свяжется специалист, чтобы договориться о бесплатной консультации. Это 30 минут в Zoom: посмотрим, как у вас сейчас устроены цифры и с чего начать.\n\n' +
    'Можно не ждать звонка и выбрать удобное время прямо здесь, бот покажет свободные окна.\n\n' +
    'Отписаться от сообщений можно командой /stop',
  welcome_anon: 'Здравствуйте! Это ФинПроект-1: финансовый директор и управленческий учёт для малого и среднего бизнеса.\n\n' +
    'Можно выбрать удобное время бесплатной консультации прямо здесь. Это 30 минут в Zoom: посмотрим, как у вас сейчас устроены цифры и с чего начать.\n\n' +
    'Отписаться от сообщений можно командой /stop',
  booked: '{name}, здравствуйте! Заявку получили, консультация записана: {when}. Встреча пройдёт в Zoom, 30 минут.\n\n' +
    'Чтобы поговорить по делу, держите под рукой:\n' +
    '• примерный оборот в месяц;\n' +
    '• какие отчёты уже есть: ДДС, ОПиУ, таблица в Excel или пока ничего;\n' +
    '• где ведёте учёт: 1С, Google Таблицы, что-то другое;\n' +
    '• что сейчас беспокоит больше всего.\n\n' +
    'Точные цифры не нужны, хватит примерных.\n\n' +
    'Отписаться от сообщений можно командой /stop',
  f0: '{name}, пока не созвонились, одна мысль.\n\n' +
    'Оборот растёт, а денег на счёте больше не становится. Знакомо? Обычно деньги застревают в запасах, долгах покупателей, авансах поставщикам или уходят на кредиты, которые в отчёте о прибыли не видны.\n\n' +
    'Семь таких причин разобрали в статье «Почему оборот не равен прибыли».\n\n' +
    'Если узнали себя, на бесплатной консультации посмотрим, где это происходит у вас.',
  f1: '{name}, три вопроса для самопроверки:\n\n' +
    '1. Сколько чистой прибыли бизнес принёс в прошлом месяце? Не выручки, а прибыли.\n' +
    '2. Хватит ли денег на зарплаты и налоги, если продажи месяц будут ниже обычного?\n' +
    '3. Какое направление зарабатывает больше всего, а какое съедает деньги?\n\n' +
    'Если где-то ответ «примерно» или «надо спросить бухгалтера», пройдите тест на 2 минуты. Он покажет слабые места в учёте, а разобрать их можно на консультации.',
  f2: '{name}, многие думают, что порядок в финансах начинается с большого финотдела. Чаще проще начать с аудита.\n\n' +
    'За 2 недели мы разбираем, как в бизнесе собираются цифры: откуда берутся, где теряются, кто за них отвечает. И по запросу собираем один ключевой отчёт: ДДС, ОПиУ или управленческий баланс. Какой нужен вам, решаем на бесплатной консультации.\n\n' +
    'Стоимость аудита 50 000 ₽. Работаем в Google Таблицах, в 1С или в нашем софте.',
  f3: '{name}, это последнее сообщение, дальше не будем беспокоить.\n\n' +
    'Если сейчас вопрос с финансами неактуален, всё в порядке. Статьи о деньгах в бизнесе собраны в базе знаний, загляните, когда будет время.\n\n' +
    'А если решите навести порядок в цифрах, запишитесь на бесплатную консультацию кнопкой ниже или на сайте. 30 минут в Zoom, ни к чему не обязывает.',
  stop: 'Готово, больше не будем присылать сообщения.\n\nЕсли понадобится помощь с финансами, напишите сюда или запишитесь на консультацию на сайте.',
  reply: '{name}, спасибо, сообщение получили и передали специалисту. Ответим в рабочее время.\n\nЕсли удобнее, выберите время консультации сразу.',
  slots: 'Выберите удобное время (по Москве). Консультация бесплатная, 30 минут в Zoom.',
  noslots: 'Свободных окон на ближайшие дни нет. Специалист свяжется с вами и предложит время. Или запишитесь на сайте.',
  busy: 'Это время только что заняли. Вот свободные окна:',
  needphone: 'Чтобы записать вас, нужен номер телефона. Оставьте заявку на сайте, это займёт минуту.'
};
function tgKb_(key) {
  var pick = [{ text: 'Выбрать время', callback_data: 'slots' }];
  var u = function (t, path) { return [{ text: t, url: TG.SITE + path }]; };
  var K = {
    welcome: [pick, u('Тест за 2 минуты', '/diagnostika/')],
    welcome_anon: [pick, u('Тест за 2 минуты', '/diagnostika/')],
    booked: null,
    f0: [u('Читать статью', '/blog/pochemu-oborot-ne-raven-pribyli-7-prichin-kassovyh-razryvov/'), pick],
    f1: [u('Пройти тест', '/diagnostika/'), pick],
    f2: [u('Подробнее об аудите', '/audit/'), u('Кейсы', '/cases/'), pick],
    f3: [pick, u('База знаний', '/baza-znanij/'), u('Записаться на сайте', '/zapis/')],
    stop: [u('Записаться на сайте', '/zapis/')],
    reply: [pick],
    noslots: [u('Записаться на сайте', '/zapis/')],
    needphone: [u('Оставить заявку', '/#contact')]
  };
  return K[key] ? { inline_keyboard: K[key] } : null;
}

/* ---------- служебное ---------- */
function tgProp_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function tgBotName_() { return tgProp_('TG_BOT_NAME') || ''; }
function tgApi_(method, payload) {
  var tok = tgProp_('TG_BOT_TOKEN'); if (!tok) return null;
  var r = UrlFetchApp.fetch('https://api.telegram.org/bot' + tok + '/' + method,
    { method: 'post', contentType: 'application/json', payload: JSON.stringify(payload || {}), muteHttpExceptions: true });
  try { return JSON.parse(r.getContentText()); } catch (x) { return null; }
}
function tgSend_(chat, text, kb) {
  var p = { chat_id: chat, text: text, disable_web_page_preview: true };
  if (kb) p.reply_markup = kb;
  return tgApi_('sendMessage', p);
}
function tgFill_(key, name, when) {
  return TG_TEXT[key].replace(/\{name\}/g, name || 'Здравствуйте').replace(/\{when\}/g, when || '');
}
function tgSendKey_(chat, key, name, when) { return tgSend_(chat, tgFill_(key, name, when), tgKb_(key)); }

/* Строка заявки: по ID (колонка S) или по chat (колонка T). Возвращает {row, v} или null. */
function tgFindLead_(col, value) {
  var sh = leadsSheet_(), n = sh.getLastRow(); if (n < 2 || !value) return null;
  var vals = sh.getRange(2, 1, n - 1, TG_COL.NEXT).getValues();
  for (var i = vals.length - 1; i >= 0; i--) if (String(vals[i][col - 1]) === String(value)) return { row: i + 2, v: vals[i] };
  return null;
}
function tgSet_(row, col, value) { leadsSheet_().getRange(row, col).setValue(value); }
function tgFirstName_(v) { return String(v[2] || '').trim().split(/\s+/)[0]; }

/* Время следующего догоняющего сообщения: от «Старт» + часы, сдвиг в дневное окно по Москве. */
function tgNextTime_(startMs, step) {
  if (step >= TG.STEPS.length) return '';
  var t = new Date(startMs + TG.STEPS[step] * 3600000);
  var h = Number(Utilities.formatDate(t, CFG.CLIENT_TZ, 'H'));
  if (h < TG.DAY_FROM) t = new Date(t.getTime() + (TG.DAY_FROM - h) * 3600000);
  else if (h >= TG.DAY_TO) t = new Date(t.getTime() + (24 - h + TG.DAY_FROM) * 3600000);
  return Utilities.formatDate(t, CFG.CLIENT_TZ, "yyyy-MM-dd'T'HH:mm:ssXXX");
}

/* ---------- вебхук ---------- */
/* Apps Script отвечает Telegram кодом 302, и Telegram считает доставку неудачной и повторяет её с задержками.
 * Поэтому после обработки: снимаем вебхук, забираем очередь через getUpdates (это подтверждает обработанные),
 * и ставим вебхук заново. Повторы отсекаются кэшем по update_id. */
function tgWebhook_(e) {
  try {
    if (e.parameter.tg !== tgProp_('TG_SECRET')) return ContentService.createTextOutput('no');
    var u = JSON.parse(e.postData.contents || '{}');
    var lock = LockService.getScriptLock(); lock.waitLock(25000);
    try {
      tgOnce_(u);
      tgApi_('deleteWebhook', { drop_pending_updates: false });
      var off = Number(u.update_id) + 1;
      for (var g = 0; g < 5; g++) {
        var r = tgApi_('getUpdates', { offset: off, timeout: 0, allowed_updates: ['message', 'callback_query'] });
        if (!r || !r.ok || !r.result || !r.result.length) break;
        r.result.forEach(function (x) { tgOnce_(x); off = Number(x.update_id) + 1; });
      }
      tgSetWebhook_(false);
    } finally { lock.releaseLock(); }
  } catch (err) { Logger.log('tg: ' + err); try { tgSetWebhook_(false); } catch (x) {} }
  return ContentService.createTextOutput('ok');
}
function tgOnce_(u) {
  var cache = CacheService.getScriptCache(), key = 'u' + u.update_id;
  if (cache.get(key)) return;
  cache.put(key, '1', 21600);
  try { tgHandle_(u); } catch (err) { Logger.log('tg handle: ' + err); }
}
function tgSetWebhook_(drop) {
  return tgApi_('setWebhook', { url: TG.WEBAPP + '?tg=' + tgProp_('TG_SECRET'), allowed_updates: ['message', 'callback_query'], drop_pending_updates: !!drop });
}
/* Страховка: если вебхук слетел (например, скрипт прервался), ставим заново. */
function tgEnsureWebhook_() {
  var i = tgApi_('getWebhookInfo', {});
  if (i && i.ok && i.result && !i.result.url) tgSetWebhook_(false);
}

function tgHandle_(u) {
  if (u.callback_query) return tgCallback_(u.callback_query);
  var m = u.message; if (!m || !m.chat || m.chat.type !== 'private') return;
  var chat = String(m.chat.id), text = String(m.text || '').trim();
  if (/^\/start/.test(text)) {
    var id = (text.split(/\s+/)[1] || '').replace(/[^A-Za-z0-9_-]/g, '');
    var lead = id ? tgFindLead_(TG_COL.ID, id) : null;
    if (!lead) return tgSendKey_(chat, 'welcome_anon');
    var nm = tgFirstName_(lead.v);
    tgSet_(lead.row, TG_COL.CHAT, chat);
    if (String(lead.v[TG_COL.BOOKED - 1]) === 'да') {
      tgSet_(lead.row, TG_COL.STATUS, 'записан');
      return tgSendKey_(chat, 'booked', nm, String(lead.v[TG_COL.WHEN - 1]) + ' МСК');
    }
    tgSendKey_(chat, 'welcome', nm);
    tgSet_(lead.row, TG_COL.STATUS, 'серия');
    tgSet_(lead.row, TG_COL.STEP, 0);
    tgSet_(lead.row, TG_COL.NEXT, tgNextTime_(Date.now(), 0));
    return;
  }
  var lead2 = tgFindLead_(TG_COL.CHAT, chat);
  if (/^\/stop/.test(text)) {
    if (lead2) tgSet_(lead2.row, TG_COL.STATUS, 'отписался');
    return tgSendKey_(chat, 'stop');
  }
  var who = lead2 ? (lead2.v[2] + ', ' + String(lead2.v[3]).replace(/^'/, '')) : ((m.from && (m.from.first_name || '')) + (m.from && m.from.username ? ' @' + m.from.username : ''));
  var grp = tgProp_('TG_CHAT_ID');
  if (grp) tgSend_(grp, 'Сообщение в боте от ' + who + ':\n\n' + text.slice(0, 3000));
  tgSendKey_(chat, 'reply', lead2 ? tgFirstName_(lead2.v) : '');
}

function tgCallback_(q) {
  var chat = String(q.message.chat.id), data = String(q.data || '');
  tgApi_('answerCallbackQuery', { callback_query_id: q.id });
  if (data === 'slots') return tgShowSlots_(chat, TG_TEXT.slots);
  if (data.indexOf('b:') === 0) {
    var lead = tgFindLead_(TG_COL.CHAT, chat);
    if (!lead) return tgSendKey_(chat, 'needphone');
    var start = new Date(Number(data.slice(2)) * 1000);
    var r = bookSlot_({ start: start.toISOString(), name: String(lead.v[2]), phone: String(lead.v[3]).replace(/^'/, ''),
      niche: String(lead.v[6] || ''), turnover: String(lead.v[7] || ''), source: 'telegram-бот' });
    if (!r.ok && r.error === 'busy') return tgShowSlots_(chat, TG_TEXT.busy);
    if (!r.ok) return tgSendKey_(chat, 'noslots');
    tgSet_(lead.row, TG_COL.STATUS, 'записан');
    tgSet_(lead.row, TG_COL.NEXT, '');
    var when = Utilities.formatDate(start, CFG.CLIENT_TZ, 'dd.MM.yyyy HH:mm') + ' МСК';
    tgSendKey_(chat, 'booked', tgFirstName_(lead.v), when);
    var grp = tgProp_('TG_CHAT_ID');
    if (grp) tgSend_(grp, 'Запись через бота: ' + lead.v[2] + ', ' + String(lead.v[3]).replace(/^'/, '') + ', ' + when);
  }
}
function tgShowSlots_(chat, title) {
  var days = findSlots_(), rows = [];
  days.forEach(function (d) {
    rows.push(d.slots.map(function (s) {
      var dw = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'][Number(Utilities.formatDate(new Date(s.start), CFG.CLIENT_TZ, 'u')) % 7];
      return { text: dw + ' ' + d.date.slice(8) + '.' + d.date.slice(5, 7) + ' ' + s.time,
               callback_data: 'b:' + Math.round(new Date(s.start).getTime() / 1000) };
    }));
  });
  if (!rows.length) return tgSendKey_(chat, 'noslots');
  rows.push([{ text: 'Другое время: на сайте', url: TG.SITE + '/zapis/' }]);
  tgSend_(chat, title, { inline_keyboard: rows });
}

/* ---------- догоняющая серия (триггер раз в 15 минут) ---------- */
function tgFollowups() {
  var lock = LockService.getScriptLock(); if (!lock.tryLock(10000)) return;
  try {
    try { tgEnsureWebhook_(); } catch (x) {}
    var sh = leadsSheet_(), n = sh.getLastRow(); if (n < 2) return;
    var vals = sh.getRange(2, 1, n - 1, TG_COL.NEXT).getValues(), now = Date.now();
    for (var i = 0; i < vals.length; i++) {
      var v = vals[i], row = i + 2;
      if (v[TG_COL.STATUS - 1] !== 'серия' || !v[TG_COL.CHAT - 1] || !v[TG_COL.NEXT - 1]) continue;
      if (String(v[TG_COL.BOOKED - 1]) === 'да') { sh.getRange(row, TG_COL.STATUS).setValue('записан'); continue; }
      var due = new Date(v[TG_COL.NEXT - 1]).getTime(); if (isNaN(due) || due > now) continue;
      var step = Number(v[TG_COL.STEP - 1] || 0);
      var r = tgSendKey_(String(v[TG_COL.CHAT - 1]), 'f' + step, tgFirstName_(v));
      if (r && r.ok === false && r.error_code === 403) { sh.getRange(row, TG_COL.STATUS).setValue('заблокировал бота'); continue; }
      var next = tgNextTime_(due - TG.STEPS[step] * 3600000, step + 1);
      sh.getRange(row, TG_COL.STEP, 1, 2).setValues([[step + 1, next]]);
      if (!next) sh.getRange(row, TG_COL.STATUS).setValue('серия завершена');
    }
  } finally { lock.releaseLock(); }
}

/* ---------- настройка: выполнить один раз из редактора ---------- */
function tgSetup() {
  var P = PropertiesService.getScriptProperties();
  if (!P.getProperty('TG_BOT_TOKEN')) throw new Error('Нет свойства TG_BOT_TOKEN');
  if (!P.getProperty('TG_SECRET')) P.setProperty('TG_SECRET', Utilities.getUuid().replace(/-/g, ''));
  P.setProperty('TG_CHAT_ID', TG.GROUP_ID);
  var me = tgApi_('getMe', {});
  if (!me || !me.ok) throw new Error('Ключ бота не принят Telegram');
  P.setProperty('TG_BOT_NAME', me.result.username);
  var wh = tgSetWebhook_(true);
  tgApi_('setMyCommands', { commands: [{ command: 'start', description: 'Начать' }, { command: 'stop', description: 'Отписаться от сообщений' }] });
  var sh = leadsSheet_();
  sh.getRange(1, TG_COL.ID, 1, 5).setValues([['ID заявки', 'Telegram (chat)', 'Бот: статус', 'Бот: шаг серии', 'Бот: следующее сообщение']]);
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'tgFollowups') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tgFollowups').timeBased().everyMinutes(15).create();
  Logger.log('Бот: @' + me.result.username + '; вебхук: ' + JSON.stringify(wh && { ok: wh.ok, description: wh.description }));
}
/* Проверка вебхука: выполнить из редактора, смотреть журнал. */
function tgCheck() {
  var i = tgApi_('getWebhookInfo', {});
  if (i && i.result) delete i.result.url;
  Logger.log(JSON.stringify(i));
}
