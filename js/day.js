document.addEventListener('DOMContentLoaded', async () => {
  const sb = window.supabaseClient;
  if (!sb) return;
  const escapeHtml = window.escapeHtml;

  const authProfile = await window.dockslotGetAuthProfile?.();
  const user = authProfile?.user;
  if (!user || authProfile?.error || !authProfile.profile || authProfile.profile.is_blocked) return window.location.href = '../index.html';

  const urlParams = new URLSearchParams(window.location.search);
  const selectedDate = urlParams.get('date');
  if (!selectedDate) return window.location.href = 'calendar.html';

  const formatBusinessDate = (isoDate) => {
    const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return match ? `${match[3]}.${match[2]}.${match[1]}` : '—';
  };
  document.getElementById('currentDateDisplay').innerText = formatBusinessDate(selectedDate);

  // Все календарные сравнения и дедлайны используют бизнес-часовой пояс РЦ.
  const getBusinessDateParts = () => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const getBusinessTodayISODate = () => {
    const values = Object.fromEntries(getBusinessDateParts().map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  };
  const getBusinessHour = () => {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Moscow', hour: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date());
    return Number(parts.find(part => part.type === 'hour')?.value ?? 0);
  };
  const getBusinessMinuteOfDay = () => {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date());
    const hour = Number(parts.find(part => part.type === 'hour')?.value ?? 0);
    const minute = Number(parts.find(part => part.type === 'minute')?.value ?? 0);
    return hour * 60 + minute;
  };
  const addBusinessDays = (isoDate, amount) => {
    const date = new Date(`${isoDate}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + amount);
    return date.toISOString().slice(0, 10);
  };
  const businessTodayISO = getBusinessTodayISODate();
  const canEditRegistryForDate = (dateString) => String(dateString || '') >= businessTodayISO;
  const isToday = selectedDate === businessTodayISO;
  const isPastDay = selectedDate < businessTodayISO;
  const currentHour = getBusinessHour();
  const maxDateISO = addBusinessDays(businessTodayISO, 29);

  const prevBtn = document.getElementById('prevDayBtn');
  const nextBtn = document.getElementById('nextDayBtn');
  const prevDateISO = addBusinessDays(selectedDate, -1);
  const nextDateISO = addBusinessDays(selectedDate, 1);
  if (prevDateISO < businessTodayISO) prevBtn.disabled = true;
  else prevBtn.onclick = () => window.location.href = `day.html?date=${prevDateISO}`;
  if (nextDateISO > maxDateISO) nextBtn.disabled = true;
  else nextBtn.onclick = () => window.location.href = `day.html?date=${nextDateISO}`;

  // Делегирование исключает гонку с role-aware навигацией, которая перемещает #logoutBtn.
  if (!document.documentElement.dataset.supplierDayLogoutBound) {
    document.documentElement.dataset.supplierDayLogoutBound = 'true';
    document.addEventListener('click', async (event) => {
      const button = event.target.closest?.('#logoutBtn');
      if (!button) return;
      event.preventDefault();
      if (button.dataset.loggingOut === 'true') return;
      button.dataset.loggingOut = 'true';
      button.setAttribute('aria-busy', 'true');
      const { error } = await sb.auth.signOut();
      if (error) {
        button.dataset.loggingOut = 'false';
        button.removeAttribute('aria-busy');
        console.error('Не удалось выполнить выход:', error);
        alert(`Не удалось выйти из системы: ${error.message || 'ошибка авторизации'}`);
        return;
      }
      window.location.replace('../index.html');
    });
  }

  // ОПТИМИЗАЦИЯ: Кэширование настроек
  async function getSettings() {
    const cached = sessionStorage.getItem('app_settings');
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        // Force one refresh when cache was created by a version older than v4.1.
        if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'booking_excluded_dates')) return parsed;
      } catch (_) { /* discard malformed/legacy cache */ }
      sessionStorage.removeItem('app_settings');
    }
    const { data, error } = await sb.from('app_settings').select('*').eq('id', 1).single();
    if (error) console.error('Не удалось загрузить системные настройки:', error);
    if (data) sessionStorage.setItem('app_settings', JSON.stringify(data));
    return data || {};
  }
  const settings = await getSettings();
  const excludedBookingDates = Array.isArray(settings.booking_excluded_dates) ? settings.booking_excluded_dates : [];
  const isExcludedBookingDate = excludedBookingDates.includes(selectedDate);
  
  const templateBtn = document.getElementById('downloadTemplateBtn');
  if (templateBtn) {
    if (settings && settings.registry_template_url) {
      templateBtn.removeAttribute('href');
      templateBtn.style.display = 'inline-flex';
      window.registryStorage.signedUrl(settings.registry_template_url).then(url => {
        templateBtn.href = url;
        templateBtn.target = '_blank';
        templateBtn.rel = 'noopener noreferrer';
      }).catch(() => { templateBtn.style.display = 'none'; });
    } else {
      templateBtn.style.display = 'inline-flex';
      templateBtn.onclick = (e) => {
        e.preventDefault();
        alert('Шаблон реестра еще не загружен администратором в настройках системы.');
      };
    }
  }

  const registryFile = document.getElementById('registryFile');
  const fileName = document.getElementById('fileName');
  const registryEditHint = document.getElementById('registryEditHint');
  if (registryFile && fileName) {
    registryFile.addEventListener('change', (e) => {
      if (e.target.files.length > 0) {
        fileName.textContent = e.target.files[0].name;
        fileName.style.color = '#10b981';
      } else {
        fileName.textContent = 'Загрузить реестр';
        fileName.style.color = '#475569';
      }
    });
  }

  const getSupplyIcon = (id, name) => {
    const n = String(name || '').toLowerCase();
    if (String(id || '').toLowerCase() === '3pl' || n === '3pl') return '3PL';
    if (id === 'orders_im' || n.includes('им')) return '📦';
    if (id === 'return' || n.includes('возврат')) return '↩️';
    if (id === 'mix' || n.includes('микс')) return '🔀';
    if (n.includes('сток')) return '🏭';
    if (n.includes('кросс')) return '🚚';
    return '🏷️'; 
  };

  const threeplSvgMarkup = `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 1.7 13.4 4.8v6.3L8 14.2l-5.4-3.1V4.8L8 1.7Z"/><path d="m2.8 4.9 5.2 3 5.2-3M8 7.9v5.9"/></svg>`;

  const typesContainer = document.getElementById('supplyTypesGroup');
  if (typesContainer && settings && settings.supply_types) {
    typesContainer.replaceChildren();
    settings.supply_types.filter(st => String(st.id) !== 'puls_return_be' && !st.integration_only).forEach(st => {
      const label = document.createElement('label');
      label.style.cssText = 'display:flex; align-items:center; gap:5px; cursor:pointer; white-space:nowrap;';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = String(st.id ?? '');
      checkbox.style.cssText = 'width:16px; height:16px; cursor:pointer;';
      if (String(st.id || '').toLowerCase() === '3pl') {
        const mark = document.createElement('span');
        mark.className = 'supply-3pl-mark';
        mark.setAttribute('aria-label', '3PL');
        mark.innerHTML = threeplSvgMarkup;
        label.append(checkbox, mark, document.createTextNode(` ${String(st.name || '3PL')}`));
      } else {
        label.append(checkbox, document.createTextNode(` ${getSupplyIcon(checkbox.value, String(st.name || ''))} ${String(st.name || '')}`));
      }
      typesContainer.appendChild(label);
    });
  }

  let isTkModal = false;
  const tkWrapper = document.getElementById('tkWrapper');
  const tkDot = document.getElementById('tkDot');
  if(tkWrapper) {
    tkWrapper.onclick = () => {
      isTkModal = !isTkModal;
      tkDot.className = isTkModal ? 'tk-dot-modal active' : 'tk-dot-modal inactive';
    };
  }

  // Для прошедших дат занятость новых слотов не требуется и RPC вызывать нельзя:
  // сервер корректно отклоняет get_slot_occupancy для дат раньше сегодняшней.
  // Историю собственных бронирований продолжаем загружать, чтобы поставщик мог
  // открыть существующую запись (правила редактирования реестра проверяются отдельно).
  // Инициализируем лимит до загрузки записей: функция распределения номеров
  // вызывается сразу после запроса и использует эту константу.
  const MAX_SUPPLIER_BOOKINGS_PER_HOUR = 3;

  const isHistoricalDate = selectedDate < getBusinessTodayISODate();
  const [{ data: bookings, error: bookingsError }, { data: occupancy, error: occupancyError }] = await Promise.all([
    sb.from('bookings')
      .select('id, slot_hour, profile_id, supply_type, supply_types, order_type, order_number, registry_file_url, comment, is_tk, slot_date, status, created_at')
      .eq('profile_id', user.id).eq('slot_date', selectedDate).eq('status', 'active'),
    isHistoricalDate
      ? Promise.resolve({ data: [], error: null })
      : sb.rpc('get_slot_occupancy', { p_slot_date: selectedDate })
  ]);
  // Ошибка проверки занятости не должна блокировать просмотр существующей записи.
  // Но новые бронирования остаются недоступны, если для сегодняшней/будущей даты
  // сервер не подтвердил занятость слотов.
  if (bookingsError) {
    console.error('Не удалось загрузить записи поставщика:', bookingsError);
    alert('Не удалось загрузить ваши записи. Обновите страницу или обратитесь в поддержку.');
    return;
  }
  const occupancyAvailable = isHistoricalDate || (!occupancyError && Array.isArray(occupancy));
  if (!occupancyAvailable) {
    console.error('Не удалось проверить занятость слотов:', {
      requestedDate: selectedDate,
      businessToday: getBusinessTodayISODate(),
      error: occupancyError
    });
  }

  const advisorySnapshot = window.dockslotLoadAdvisory?.loadSnapshot
    ? await window.dockslotLoadAdvisory.loadSnapshot(sb, selectedDate, selectedDate)
    : null;
  const advisorySettings = advisorySnapshot?.settings || {};
  const advisoryDay = (advisorySnapshot?.days || []).find(item => String(item.slot_date) === String(selectedDate));
  const advisoryHoursByHour = new Map((advisorySnapshot?.hours || []).map(item => [Number(item.slot_hour), item]));
  window.dockslotLoadAdvisory?.renderDayDetail(document.getElementById('loadAdvisoryDayDetail'), advisoryDay, advisorySettings);

  const slotsContainer = document.getElementById('slotsContainer');
  slotsContainer.innerHTML = '';
  if (!occupancyAvailable) {
    const warning = document.createElement('div');
    warning.setAttribute('role', 'status');
    warning.style.cssText = 'margin:0 0 14px;padding:12px 14px;border-radius:10px;background:#fff7ed;border:1px solid #fdba74;color:#9a3412;font-size:13px;line-height:1.45;';
    warning.textContent = 'Не удалось проверить доступность новых слотов. Новую запись временно оформить нельзя, но существующую запись можно открыть и заменить реестр до конца дня приезда.';
    slotsContainer.appendChild(warning);
  }
  
  const groups = {
    morning: { title: '☕ Утро', el: null },
    afternoon: { title: '☀️ День', el: null },
    evening: { title: '🌙 Вечер (от 17:00)', el: null }
  };

  for (const key in groups) {
    const groupDiv = document.createElement('div');
    groupDiv.className = 'time-group';
    groupDiv.innerHTML = `<div class="time-group-title">${groups[key].title}</div><div class="slot-grid"></div>`;
    groups[key].el = groupDiv.querySelector('.slot-grid');
    slotsContainer.appendChild(groupDiv);
  }

  const startHour = settings?.slot_start_hour ?? 9;
  const endHour = settings?.slot_end_hour ?? 17;
  const deadlineHours = settings?.booking_deadline_hours ?? 1;

  const orderTypeLabels = { order: 'Заказ', upd: 'УПД', etrn: 'ЭТрН' };

  // Позиции «Бронь 1/2/3» динамические: сортируем действующие записи по времени создания.
  // После удаления записи оставшиеся автоматически сдвигаются и заполняют позиции слева направо.
  // Никакие номера не записываются в localStorage или Supabase.
  const orderedBookingsForSlots = [...(bookings || [])].sort((a, b) =>
    Number(a.slot_hour) - Number(b.slot_hour)
    || String(a.created_at || '').localeCompare(String(b.created_at || ''))
    || String(a.id || '').localeCompare(String(b.id || ''))
  );
  const nextNumberByHour = new Map();
  for (const booking of orderedBookingsForSlots) {
    const hourKey = String(booking.slot_hour);
    const nextNumber = (nextNumberByHour.get(hourKey) || 0) + 1;
    booking._displaySlotNumber = nextNumber;
    nextNumberByHour.set(hourKey, nextNumber);
  }

  function getNewBookingBlockReason(isPast, mainLeft, reserveLeft) {
    if (isExcludedBookingDate) return 'Новые записи на эту дату закрыты';
    if (isPast) return 'Время для новых записей вышло';
    if (!occupancyAvailable) return 'Не удалось проверить свободные места';
    if (mainLeft <= 0 && reserveLeft <= 0) return 'В выбранном периоде свободных мест нет';
    return '';
  }

  function makeSlotStatus(text, modifier = '') {
    const el = document.createElement('div');
    el.className = `slot-status${modifier ? ` ${modifier}` : ''}`;
    el.textContent = text;
    return el;
  }

  function makeSlotButton(text, className, onClick, disabled = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = text;
    button.disabled = disabled;
    if (onClick) button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  for (let hour = startHour; hour <= endHour; hour++) {
    // Номера берутся из локальной карты браузера; Supabase по-прежнему не меняется.
    const hourBookings = (bookings || [])
      .filter(b => Number(b.slot_hour) === Number(hour))
      .slice()
      .sort((a, b) => Number(a._displaySlotNumber || 99) - Number(b._displaySlotNumber || 99)
        || String(a.created_at || '').localeCompare(String(b.created_at || ''))
        || String(a.id || '').localeCompare(String(b.id || '')));
    const myBookingCount = hourBookings.length;
    const bookingByNumber = new Map();
    hourBookings.forEach((booking) => {
      const number = Number(booking._displaySlotNumber);
      if (number >= 1 && number <= MAX_SUPPLIER_BOOKINGS_PER_HOUR && !bookingByNumber.has(number)) {
        bookingByNumber.set(number, booking);
      }
    });

    const slotOccupancy = (occupancy || []).find(row => Number(row.slot_hour) === Number(hour)) || {};
    const reserveUsed = Number(slotOccupancy.reserve_used || 0);
    const mainUsed = Number(slotOccupancy.main_used || 0);
    const reserveLeft = Math.max(0, Number(settings.reserve_slots_per_hour || 3) - reserveUsed);
    const mainLeft = Math.max(0, Number(settings.slots_per_hour || 5) - mainUsed);
    const freeCount = reserveLeft + mainLeft;

    let isPast = isPastDay;
    if (isToday && currentHour >= hour - deadlineHours) isPast = true;
    const blockReason = getNewBookingBlockReason(isPast, mainLeft, reserveLeft);
    const canCreate = !blockReason && occupancyAvailable && !isExcludedBookingDate;

    const card = document.createElement('div');
    card.className = 'slot-card';
    card.dataset.slotHour = String(hour);
    if (myBookingCount > 0) card.classList.add('slot-booked', 'has-supplier-bookings');
    else if (canCreate && freeCount > 0) card.classList.add('slot-free');
    else if (occupancyAvailable && freeCount <= 0) card.classList.add('slot-full', 'inactive');
    else card.classList.add('slot-closed', 'inactive');

    const timeElement = document.createElement('div');
    timeElement.className = 'slot-time';
    timeElement.textContent = `${hour}:00 - ${hour + 1}:00`;
    card.appendChild(timeElement);
    window.dockslotLoadAdvisory?.applyHourCard(card, advisoryHoursByHour.get(Number(hour)), advisorySettings);

    if (myBookingCount > 0) {
      const bookingList = document.createElement('div');
      bookingList.className = 'supplier-bookings';
      bookingList.setAttribute('aria-label', 'Ваши записи в этом временном периоде');

      for (let slotNumber = 1; slotNumber <= MAX_SUPPLIER_BOOKINGS_PER_HOUR; slotNumber++) {
        const booking = bookingByNumber.get(slotNumber);
        if (booking) {
          const recordButton = document.createElement('button');
          recordButton.type = 'button';
          recordButton.className = 'supplier-booking-row is-booked';
          recordButton.textContent = `Бронь ${slotNumber}`;
          const docType = orderTypeLabels[booking.order_type] || 'Документ';
          const docNumber = String(booking.order_number || '').trim();
          recordButton.title = `Бронь ${slotNumber}: ${docType}${docNumber ? ` №${docNumber}` : ''}. Открыть подробнее`;
          recordButton.setAttribute('aria-label', recordButton.title);
          recordButton.addEventListener('click', () => openDetailsModal(booking, hour));
          bookingList.appendChild(recordButton);
        } else {
          const addButton = document.createElement('button');
          const isNextPosition = slotNumber === myBookingCount + 1;
          const canAddHere = isNextPosition && canCreate;
          addButton.type = 'button';
          addButton.className = `supplier-booking-row is-add${canAddHere ? '' : ' is-disabled'}`;
          addButton.title = canAddHere
            ? `Добавить бронь ${slotNumber}`
            : (isNextPosition ? (blockReason || 'Нет свободных слотов') : 'Сначала заполните предыдущую позицию');
          addButton.setAttribute('aria-label', addButton.title);
          addButton.disabled = !canAddHere;
          addButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
          if (canAddHere) addButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openCreateModal(hour, mainLeft);
          });
          bookingList.appendChild(addButton);
        }
      }
      card.appendChild(bookingList);

      const status = freeCount > 0 && canCreate
        ? makeSlotStatus(`Свободных мест: ${mainLeft} осн. / ${reserveLeft} рез.`, 'status-availability')
        : makeSlotStatus((occupancyAvailable && freeCount <= 0) ? 'Нет свободных слотов' : (blockReason || 'Нет свободных слотов'), 'status-unavailable');
      card.appendChild(status);
    } else {
      if (canCreate && freeCount > 0) {
        card.appendChild(makeSlotButton('Записаться', 'btn-book', () => openCreateModal(hour, mainLeft)));
        card.appendChild(makeSlotStatus(`Свободных мест: ${mainLeft} осн. / ${reserveLeft} рез.`, 'status-availability'));
      } else {
        const unavailableText = (occupancyAvailable && freeCount <= 0)
          ? 'Нет свободных слотов'
          : (blockReason || 'Запись недоступна');
        card.classList.add('slot-full', 'inactive');
        card.appendChild(makeSlotButton('Записаться', 'btn-disabled', null, true));
        card.appendChild(makeSlotStatus(unavailableText, 'status-unavailable'));
      }
    }

    if (hour < 12) groups.morning.el.appendChild(card);
    else if (hour < 17) groups.afternoon.el.appendChild(card);
    else groups.evening.el.appendChild(card);
  }

  for (const key in groups) {
    if (groups[key].el.children.length === 0) {
      groups[key].el.parentElement.style.display = 'none';
    }
  }

  if (advisorySnapshot?.settings && window.dockslotLoadAdvisory?.watch) {
    window.dockslotLoadAdvisory.watch(sb, async () => {
      const fresh = await window.dockslotLoadAdvisory.loadSnapshot(sb, selectedDate, selectedDate);
      const freshSettings = fresh?.settings || {};
      const freshDay = (fresh?.days || []).find(item => String(item.slot_date) === String(selectedDate));
      const freshHours = new Map((fresh?.hours || []).map(item => [Number(item.slot_hour), item]));
      window.dockslotLoadAdvisory.renderDayDetail(document.getElementById('loadAdvisoryDayDetail'), freshDay, freshSettings);
      document.querySelectorAll('.slot-card[data-slot-hour]').forEach((card) => {
        window.dockslotLoadAdvisory.applyHourCard(card, freshHours.get(Number(card.dataset.slotHour)), freshSettings);
      });
    }, advisorySettings);
  }

  // Переменные состояния для редактирования
  let currentMainLeft = 0;
  let currentEditBookingId = null;
  let currentEditOriginalTypes = [];
  let existingFileUrl = null;

  const createModal = document.getElementById('bookingModal');
  const hourInput = document.getElementById('selectedHour');

  function openCreateModal(hour, mainLeft) {
    currentEditBookingId = null;
    currentEditOriginalTypes = [];
    existingFileUrl = null;
    hourInput.value = hour;
    currentMainLeft = mainLeft;
    
    document.getElementById('bookingModalTitle').innerText = 'Новая запись';
    document.getElementById('submitBookingBtn').innerText = 'Подтвердить запись';
    document.getElementById('bookingForm').reset();
    
    if (fileName) {
      fileName.textContent = 'Загрузить реестр';
      fileName.style.color = '#475569';
    }
    if (registryFile) registryFile.value = '';
    if (registryEditHint) registryEditHint.style.display = 'none';
    isTkModal = false;
    if(tkDot) tkDot.className = 'tk-dot-modal inactive';

    createModal.style.display = 'flex';
  }

  function openEditModal(b, hour) {
    currentEditBookingId = b.id;
    requestedSupplierSlotNumber = null;
    existingFileUrl = b.registry_file_url;
    hourInput.value = hour; 

    document.getElementById('bookingModalTitle').innerText = 'Редактирование записи';
    document.getElementById('submitBookingBtn').innerText = 'Сохранить изменения';
    document.getElementById('bookingForm').reset();

    const types = b.supply_types?.length ? b.supply_types : [b.supply_type];
    currentEditOriginalTypes = types.filter(Boolean).map(String);
    document.querySelectorAll('#supplyTypesGroup input').forEach(cb => {
      cb.checked = types.includes(cb.value);
    });

    document.getElementById('orderType').value = ['order', 'upd', 'etrn'].includes(b.order_type) ? b.order_type : 'order';
    document.getElementById('orderNumber').value = b.order_number || '';
    document.getElementById('bookingComment').value = b.comment || '';

    isTkModal = !!b.is_tk;
    if(tkDot) tkDot.className = isTkModal ? 'tk-dot-modal active' : 'tk-dot-modal inactive';

    if (fileName) {
      fileName.textContent = b.registry_file_url ? 'Файл прикреплен (нажмите, чтобы заменить)' : 'Загрузить реестр';
      fileName.style.color = b.registry_file_url ? '#10b981' : '#475569';
    }
    if (registryFile) registryFile.value = '';
    if (registryEditHint) registryEditHint.style.display = canEditRegistryForDate(selectedDate) ? 'block' : 'none';

    createModal.style.display = 'flex';
  }

  document.getElementById('closeModalBtn').onclick = () => createModal.style.display = 'none';

  document.getElementById('bookingForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    
    const file = registryFile.files[0];
    if (currentEditBookingId && file && !canEditRegistryForDate(selectedDate)) {
      return alert('Реестр можно изменить только до конца дня приезда.');
    }
    
    if (!currentEditBookingId && !file) {
      return alert('Пожалуйста, загрузите реестр поставки (.csv)');
    }

    const selectedTypes = Array.from(document.querySelectorAll('#supplyTypesGroup input:checked')).map(cb => cb.value);
    // Keep the integration-only type intact when an operator edits a PULSE booking.
    if (currentEditOriginalTypes.includes('puls_return_be') && !selectedTypes.includes('puls_return_be')) selectedTypes.push('puls_return_be');
    if (selectedTypes.length === 0) return alert('Выберите хотя бы один тип поставки');

    const isReserveOnly = selectedTypes.length === 1 && ['orders_im', '3pl'].includes(selectedTypes[0]);
    
    if (!currentEditBookingId && !isReserveOnly && currentMainLeft <= 0) {
      return alert('В этом слоте закончились основные места. Запись доступна для типов «Заказ ИМ» и «3PL».');
    }

    // Поставщик может создать запись на завтра с типом «Возврат» или добавить
    // этот тип к существующей записи только до 17:59 включительно по Москве.
    // Существующие записи, в которых «Возврат» уже выбран, можно редактировать
    // после дедлайна, если сам тип не добавляется заново.
    const hasReturnType = selectedTypes.includes('return');
    const bookingComment = document.getElementById('bookingComment').value.trim();
    if (hasReturnType && !window.DockSlotVzuDocuments?.hasVzuNumber(bookingComment)) {
      return alert('Для типа поставки «Возврат» требуется указать номер ВзУ в комментарии к записи.');
    }
    const isAddingReturnType = hasReturnType && (
      !currentEditBookingId || !currentEditOriginalTypes.includes('return')
    );
    const businessTomorrowISO = addBusinessDays(businessTodayISO, 1);
    if (isAddingReturnType && selectedDate === businessTomorrowISO
        && getBusinessMinuteOfDay() >= (18 * 60)) {
      return alert('Запись на завтра с типом «Возврат» можно создать или дополнить этим типом сегодня только до 17:59 по московскому времени.');
    }

    // Сохраняем прежнее ограничение по количеству дней предварительной записи.
    if (!currentEditBookingId && hasReturnType) {
      const returnDeadlineDays = settings.return_deadline_days || 0;
      if (returnDeadlineDays > 0) {
        const minAllowedDateISO = addBusinessDays(businessTodayISO, returnDeadlineDays);
        if (selectedDate < minAllowedDateISO) {
          return alert(`Для поставок, включающих "Возврат", запись возможна только начиная с ${formatBusinessDate(minAllowedDateISO)}.`);
        }
      }
    }

    const btn = document.getElementById('submitBookingBtn');
    btn.innerText = 'Сохранение...';
    btn.disabled = true;

    let finalFileUrl = existingFileUrl;

    if (file) {
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100);
      const newFilePath = `${user.id}/${Date.now()}_${safeName}`;
      try {
        finalFileUrl = await window.registryStorage.upload(file, newFilePath);
      } catch (uploadError) {
        alert(`Ошибка загрузки файла: ${uploadError.message || 'проверьте формат и размер файла'}`);
        btn.innerText = currentEditBookingId ? 'Сохранить изменения' : 'Подтвердить запись';
        btn.disabled = false;
        return;
      }
    }

    const payload = {
      supply_types: selectedTypes,
      order_type: ['order', 'upd', 'etrn'].includes(document.getElementById('orderType')?.value) ? document.getElementById('orderType').value : 'order',
      order_number: document.getElementById('orderNumber').value,
      registry_file_url: finalFileUrl,
      is_tk: isTkModal,
      comment: bookingComment
    };

    let errorResult;

    if (currentEditBookingId) {
      const { error } = await sb.from('bookings').update(payload).eq('id', currentEditBookingId);
      errorResult = error;
    } else {
      payload.profile_id = user.id;
      payload.slot_date = selectedDate;
      payload.slot_hour = parseInt(hourInput.value);
      payload.status = 'active';
      const { error } = await sb.from('bookings').insert([payload]).select('id').single();
      errorResult = error;
    }

    if (errorResult) {
      alert('Ошибка записи: ' + errorResult.message);
      btn.innerText = currentEditBookingId ? 'Сохранить изменения' : 'Подтвердить запись';
      btn.disabled = false;
    } else {
      if (currentEditBookingId && currentEditOriginalTypes.includes('puls_return_be')) {
        const { error: syncError } = await sb.functions.invoke('dockslot-puls-sync', {
          body: { action: 'upsert', booking_id: currentEditBookingId }
        });
        if (syncError) console.error('[PULSE sync] Не удалось передать изменения в ПУЛЬС:', syncError.message);
      }
      window.location.reload();
    }
  });

  const detailsModal = document.getElementById('bookingDetailsModal');
  document.getElementById('closeDetailsModalBtn').onclick = () => detailsModal.style.display = 'none';

  function openDetailsModal(b, hour) {
    const slotNumber = Number(b._displaySlotNumber) || 1;
    const detailsTitle = document.getElementById('bookingDetailsTitle');
    if (detailsTitle) detailsTitle.textContent = `Запись ${slotNumber} — подробнее`;
    const supplyDict = {}; 
    if(settings.supply_types) settings.supply_types.forEach(st => supplyDict[st.id] = st.name);
    
    const formatSupplyType = (t) => String(t).toLowerCase() === '3pl'
      ? '3PL'
      : `${getSupplyIcon(t, supplyDict[t] || t)} ${supplyDict[t] || t}`.trim();
    const typesStr = b.supply_types?.length ? b.supply_types.map(formatSupplyType).join(', ') : formatSupplyType(b.supply_type);
    
    document.getElementById('modalDate').innerText = formatBusinessDate(selectedDate);
    document.getElementById('modalTime').innerText = `${hour}:00 - ${hour+1}:00`;
    document.getElementById('modalType').textContent = typesStr;
    const oTypes = { 'order': 'Заказ', 'upd': 'УПД', 'etrn': 'ЭТрН' };
    document.getElementById('modalDoc').innerText = `${oTypes[b.order_type] || b.order_type} №${b.order_number}`;
    document.getElementById('modalTk').innerText = b.is_tk ? 'Да' : 'Нет';
    document.getElementById('modalComment').innerText = b.comment || 'Нет комментария';
    
    const fileLink = document.getElementById('modalFileLink');
    if (b.registry_file_url) {
      fileLink.removeAttribute('href');
      fileLink.innerText = 'Скачать файл';
      fileLink.style.display = 'inline-block';
      window.registryStorage.signedUrl(b.registry_file_url).then(url => {
        fileLink.href = url;
        fileLink.target = '_blank';
        fileLink.rel = 'noopener noreferrer';
      }).catch(() => { fileLink.style.display = 'none'; });
    } else {
      fileLink.style.display = 'none';
    }
    
    const editBtn = document.getElementById('editBookingBtn');
    if (!canEditRegistryForDate(selectedDate)) {
      editBtn.style.display = 'none';
    } else {
      editBtn.style.display = 'block';
      editBtn.onclick = () => {
        detailsModal.style.display = 'none';
        openEditModal(b, hour);
      };
    }
    
    document.getElementById('deleteBookingBtn').onclick = async () => {
      if(confirm('Отменить запись?')) {
        if ((Array.isArray(b.supply_types) ? b.supply_types : [b.supply_type]).map(String).includes('puls_return_be')) {
          const { error: syncError } = await sb.functions.invoke('dockslot-puls-sync', {
            body: { action: 'cancel', booking_id: b.id }
          });
          if (syncError) {
            alert('Не удалось синхронизировать отмену с ПУЛЬС: ' + syncError.message);
            return;
          }
        }
        await sb.from('bookings').delete().eq('id', b.id);
        window.location.reload();
      }
    };
    detailsModal.style.display = 'flex';
  }
  
  window.onclick = (e) => { 
    if (e.target === createModal) createModal.style.display = 'none';
    if (e.target === detailsModal) detailsModal.style.display = 'none';
  };

  // Открытие конкретной записи по переходу из окна «Мои слоты» календаря.
  const requestedEditBookingId = urlParams.get('editBooking');
  if (requestedEditBookingId) {
    const requestedBooking = (bookings || []).find(item => String(item.id) === String(requestedEditBookingId));
    if (requestedBooking && canEditRegistryForDate(selectedDate)) {
      openEditModal(requestedBooking, Number(requestedBooking.slot_hour));
    } else if (!requestedBooking) {
      alert('Не удалось найти эту запись. Обновите календарь и попробуйте снова.');
    }
  }
});
