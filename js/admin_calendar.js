document.addEventListener('DOMContentLoaded', async () => {
  // Keep the VzU filter choice available even if an older cached HTML page is served.
  const vzuFilterSelect = document.getElementById('filterOrderType');
  if (vzuFilterSelect && !Array.from(vzuFilterSelect.options).some((option) => option.value === 'vzu')) {
    const vzuOption = document.createElement('option');
    vzuOption.value = 'vzu';
    vzuOption.textContent = 'ВзУ';
    vzuFilterSelect.appendChild(vzuOption);
  }
  const sb = window.supabaseClient;
  if (!sb) return;
  const escapeHtml = window.escapeHtml;
  const authProfile = await window.dockslotGetAuthProfile?.();
  const user = authProfile?.user;
  const profile = authProfile?.profile;
  if (!user) return window.location.href = '../index.html';

  if (authProfile?.error || !profile || profile.is_blocked || !['admin', 'super_admin', 'operator', 'viewer'].includes(profile.role)) {
    return window.location.href = 'calendar.html';
  }

  const isAdmin = ['admin', 'super_admin'].includes(profile.role);
  const isOperator = profile.role === 'operator';
  const isViewer = profile.role === 'viewer';
  const canViewPastBookings = isAdmin || isOperator || isViewer;
  
  if (isViewer) document.body.classList.add('role-viewer');

  const pastToggle = document.getElementById('showPastBtn');
  const pastToggleIcon = document.getElementById('showPastIcon');
  const exportRegistryButton = document.getElementById('exportRegistryBtn');
  const calendarGrid = document.getElementById('calendarGrid');
  const selectedExportDates = new Set();
  let dateSelectionMode = false;
  let advisorySnapshot = null;
  let advisoryWatcher = null;

  const syncPastToggleIcon = () => {
    if (!pastToggleIcon || !pastToggle) return;
    pastToggleIcon.classList.toggle('is-active', pastToggle.checked);
    pastToggleIcon.setAttribute('aria-pressed', String(pastToggle.checked));
  };
  const syncExportButton = () => {
    if (!exportRegistryButton) return;
    exportRegistryButton.classList.toggle('is-active', dateSelectionMode);
    exportRegistryButton.classList.toggle('is-pulsing', dateSelectionMode && selectedExportDates.size > 0);
    exportRegistryButton.setAttribute('aria-pressed', String(dateSelectionMode));
    exportRegistryButton.title = dateSelectionMode && selectedExportDates.size > 0
      ? 'Нажмите, чтобы скачать общий реестр выбранных дней'
      : 'Выгрузить общий реестр';
  };
  const syncSelectedDateCell = (date) => {
    if (!calendarGrid) return;
    const cell = [...calendarGrid.querySelectorAll('.day-cell')].find(item => item.dataset.date === date);
    if (!cell) return;
    const checked = selectedExportDates.has(date);
    cell.classList.toggle('selected-for-export', checked);
    const checkbox = cell.querySelector('.day-select-check');
    if (checkbox) checkbox.checked = checked;
    syncExportButton();
  };
  const setSelectedExportDate = (date, selected) => {
    if (selected) selectedExportDates.add(date);
    else selectedExportDates.delete(date);
    syncSelectedDateCell(date);
  };
  if (canViewPastBookings && pastToggle) {
    const pastToggleContainer = document.getElementById('adminPastToggleContainer');
    if (pastToggleContainer) pastToggleContainer.style.display = 'flex';
    syncPastToggleIcon();
  }

  document.getElementById('logoutBtn').onclick = async (e) => {
    e.preventDefault(); await sb.auth.signOut(); window.location.href = '../index.html';
  };

  let favoriteFilterActive = false;
  let favoriteSupplierIds = new Set();
  if (isAdmin) {
    try { favoriteSupplierIds = await window.DockSlotFavorites.load(sb, user.id); }
    catch (error) { console.error('Не удалось загрузить избранных поставщиков:', error); }
    window.DockSlotFavorites?.createFilterButton(document.getElementById('favoritesFilterMount'), (active) => {
      favoriteFilterActive = active;
      renderCalendar();
    });
  }
  const applyFavoriteFilter = (query) => {
    if (!favoriteFilterActive) return query;
    const ids = [...favoriteSupplierIds];
    return ids.length ? query.in('profile_id', ids) : query.eq('profile_id', '00000000-0000-0000-0000-000000000000');
  };

  // Настройки вместимости должны совпадать с поставщиком: учитываем основные
  // И резервные слоты. Старый sessionStorage мог содержать неполный набор полей,
  // поэтому обновляем его, если в кэше отсутствуют параметры вместимости.
  async function getSettings() {
    const cached = sessionStorage.getItem('app_settings');
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'slots_per_hour')
          && Object.prototype.hasOwnProperty.call(parsed, 'reserve_slots_per_hour')) {
          return parsed;
        }
      } catch (_) { /* discard malformed or outdated cache */ }
      sessionStorage.removeItem('app_settings');
    }

    const { data, error } = await sb.from('app_settings')
      .select('slot_start_hour, slot_end_hour, slots_per_hour, reserve_slots_per_hour, available_days, supply_types')
      .eq('id', 1)
      .single();
    if (error) console.error('[DockSlot admin calendar] Не удалось загрузить настройки вместимости:', error);
    if (data) sessionStorage.setItem('app_settings', JSON.stringify(data));
    return data || {};
  }
  
  const settingsData = await getSettings();
  const settings = {
    slot_start_hour: settingsData.slot_start_hour ?? 9,
    slot_end_hour: settingsData.slot_end_hour ?? 17,
    slots_per_hour: settingsData.slots_per_hour ?? 5,
    reserve_slots_per_hour: settingsData.reserve_slots_per_hour ?? 3,
    available_days: settingsData.available_days ?? [1, 2, 3, 4, 5, 6, 7],
    supply_types: settingsData.supply_types ?? []
  };

  const styleBlock = document.createElement('style');
  styleBlock.innerHTML = `
    .day-cell.inactive::before { display: block !important; }
    .day-cell.inactive { background-color: #f1f5f9 !important; opacity: 0.5 !important; cursor: pointer !important; pointer-events: auto !important; }
  `;
  document.head.appendChild(styleBlock);

  const isPulsReturnBooking = (booking) => {
    const types = Array.isArray(booking?.supply_types) && booking.supply_types.length
      ? booking.supply_types.map(String)
      : [String(booking?.supply_type || '')];
    return types.length === 1 && types[0] === 'puls_return_be';
  };

  const getSupplyIcon = (id, name) => {
    const n = String(name || '').toLowerCase();
    if (String(id || '').toLowerCase() === '3pl' || n === '3pl') return '3PL';
    if (id === 'puls_return_be' || n.includes('возврат с бе')) return '🏢';
    if (id === 'orders_im' || n.includes('им')) return '📦';
    if (id === 'return' || n.includes('возврат')) return '↩️';
    if (id === 'mix' || n.includes('микс')) return '🔀';
    if (n.includes('сток')) return '🏭';
    if (n.includes('кросс')) return '🚚';
    return '🏷️'; 
  };

  const threeplSvgMarkup = `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 1.7 13.4 4.8v6.3L8 14.2l-5.4-3.1V4.8L8 1.7Z"/><path d="m2.8 4.9 5.2 3 5.2-3M8 7.9v5.9"/></svg>`;
  const threeplMarkup = `<span class="supply-3pl-mark" aria-label="3PL"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 1.7 13.4 4.8v6.3L8 14.2l-5.4-3.1V4.8L8 1.7Z"/><path d="m2.8 4.9 5.2 3 5.2-3M8 7.9v5.9"/></svg><strong>3PL</strong></span>`;

  const filterSupplyType = document.getElementById('filterSupplyType');
  if (filterSupplyType && settings.supply_types) {
    filterSupplyType.replaceChildren();
    const allOption = document.createElement('option');
    allOption.value = '';
    allOption.textContent = 'Все типы';
    filterSupplyType.appendChild(allOption);
    settings.supply_types.forEach(st => {
      const option = document.createElement('option');
      option.value = String(st.id ?? '');
      option.textContent = String(st.name || '');
      filterSupplyType.appendChild(option);
    });
  }

  const fillCheckboxes = (containerId) => {
    const el = document.getElementById(containerId);
    if (!el || !settings.supply_types) return;
    el.replaceChildren();
    settings.supply_types.filter(st => String(st.id) !== 'puls_return_be' && !st.integration_only).forEach(st => {
      const label = document.createElement('label');
      label.className = 'checkbox-label';
      label.style.cssText = 'display:flex; align-items:center; gap:4px; cursor:pointer; white-space:nowrap;';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = String(st.id ?? '');
      if (String(st.id || '').toLowerCase() === '3pl') {
        const mark = document.createElement('span');
        mark.className = 'supply-3pl-mark';
        mark.setAttribute('aria-label', '3PL');
        mark.innerHTML = threeplSvgMarkup;
        label.append(checkbox, mark, document.createTextNode(` ${String(st.name || '3PL')}`));
      } else {
        label.append(checkbox, document.createTextNode(` ${getSupplyIcon(checkbox.value, String(st.name || ''))} ${String(st.name || '')}`));
      }
      el.appendChild(label);
    });
  };
  fillCheckboxes('mSupplyTypesGroup');

  const mHourSelect = document.getElementById('mHour');
  if (mHourSelect) {
    mHourSelect.innerHTML = '';
    for (let h = settings.slot_start_hour; h <= settings.slot_end_hour; h++) {
      mHourSelect.innerHTML += `<option value="${h}">${h}:00 - ${h+1}:00</option>`;
    }
  }

  const getBusinessTodayISODate = () => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  };
  const businessTodayISO = getBusinessTodayISODate();
  const [todayYear, todayMonth, todayDay] = businessTodayISO.split('-').map(Number);
  const today = new Date(todayYear, todayMonth - 1, todayDay, 12, 0, 0, 0);
  const canEditRegistryForDate = (dateString) => String(dateString || '') >= businessTodayISO;
  const resolveOrderTypeForUpdate = (selectId, currentOrderType) => {
    const allowed = ['order', 'upd', 'etrn'];
    const selected = document.getElementById(selectId)?.value;
    if (allowed.includes(selected)) return selected;
    if (allowed.includes(currentOrderType)) return currentOrderType;
    return 'order';
  };

  // Match server-side bookings validation (security_hardening_v4_1.sql):
  // order_number <= 200 characters; comment <= 5000 characters.
  function validateBookingTextLengths(orderNumber, comment) {
    const orderLength = Array.from(String(orderNumber ?? '')).length;
    const commentLength = Array.from(String(comment ?? '')).length;
    if (orderLength > 200) {
      alert(`Номер документа содержит ${orderLength} символов. Максимум — 200. Сократите номер перед сохранением.`);
      return false;
    }
    if (commentLength > 5000) {
      alert(`Комментарий содержит ${commentLength} символов. Максимум — 5000. Сократите комментарий перед сохранением.`);
      return false;
    }
    return true;
  }
  const normalizeSupplyTypeName = (value) => String(value || '').trim().toLocaleLowerCase('ru-RU');
  const isReturnSupplyType = (value) => {
    const type = (settings.supply_types || []).find(item => String(item.id ?? '') === String(value ?? ''));
    return String(value || '') !== 'puls_return_be' && (String(value || '').toLowerCase() === 'return' || normalizeSupplyTypeName(type?.name || value).includes('возврат'));
  };
  const extractVzuDocuments = (comment) => (window.DockSlotVzuDocuments?.extractNumbers(comment) || [])
    .map((number) => `ВЗУ - ${number}`);
  const matchesVzuComment = (comment, searchValue) =>
    Boolean(window.DockSlotVzuDocuments?.matchesSearch(comment, searchValue));
  const csvEscape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const formatCsvDate = (isoDate) => {
    const [year, month, day] = String(isoDate || '').split('-');
    return year && month && day ? `${day}.${month}.${year}` : String(isoDate || '');
  };

  async function exportConsolidatedRegistry() {
    if (!(isAdmin || isOperator)) return;
    const selectedDates = [...selectedExportDates].sort();
    if (!selectedDates.length) {
      alert('Сначала отметьте хотя бы один день в календаре.');
      return;
    }

    const filterSupplier = document.getElementById('filterSupplier')?.value.trim() || '';
    const filterDoc = document.getElementById('filterDoc')?.value.trim() || '';
    const filterSupply = document.getElementById('filterSupplyType')?.value || '';
    const filterOrder = document.getElementById('filterOrderType')?.value || '';

    let query = sb.from('bookings')
      .select('id, profile_id, slot_date, slot_hour, order_number, order_type, supply_type, supply_types, comment, profiles!inner(company_name, inn)')
      .eq('status', 'active')
      .in('slot_date', selectedDates);
    if (filterDoc && filterOrder !== 'vzu') query = query.ilike('order_number', `%${filterDoc}%`);
    if (filterOrder && filterOrder !== 'vzu') query = query.eq('order_type', filterOrder);
    if (filterSupplier) query = query.or(`company_name.ilike.%${filterSupplier}%,inn.ilike.%${filterSupplier}%`, { foreignTable: 'profiles' });
    if (filterSupply) query = query.contains('supply_types', JSON.stringify([filterSupply]));
    query = applyFavoriteFilter(query);

    exportRegistryButton?.classList.add('is-exporting');
    if (exportRegistryButton) exportRegistryButton.disabled = true;
    try {
      const { data, error } = await query;
      if (error) throw error;
      const bookings = (data || []).filter((booking) => filterOrder !== 'vzu' || matchesVzuComment(booking.comment, filterDoc)).slice().sort((a, b) =>
        String(a.slot_date).localeCompare(String(b.slot_date)) ||
        Number(a.slot_hour) - Number(b.slot_hour) ||
        String(Array.isArray(a.profiles) ? a.profiles[0]?.company_name : a.profiles?.company_name).localeCompare(
          String(Array.isArray(b.profiles) ? b.profiles[0]?.company_name : b.profiles?.company_name), 'ru'
        )
      );
      if (!bookings.length) {
        alert('За выбранные дни по текущим фильтрам записи не найдены.');
        return;
      }

      const returnFilterSelected = Boolean(filterSupply) && isReturnSupplyType(filterSupply);
      const vzuFilterSelected = filterOrder === 'vzu';
      const rows = [[
        'Порядковый номер',
        'Наименование поставщика',
        'Дата слота',
        'Время слота',
        'Номер документа',
        'Комментарий'
      ]];
      bookings.forEach((booking, index) => {
        const profile = Array.isArray(booking.profiles) ? (booking.profiles[0] || {}) : (booking.profiles || {});
        const companyName = profile.company_name || '';
        const hour = Number(booking.slot_hour);
        const time = Number.isFinite(hour) ? `${String(hour).padStart(2, '0')}:00–${String(hour + 1).padStart(2, '0')}:00` : '';
        const bookingTypes = booking.supply_types?.length ? booking.supply_types : [booking.supply_type].filter(Boolean);
        const rowIsReturn = returnFilterSelected;
        const documentNumber = (rowIsReturn || vzuFilterSelected)
          ? extractVzuDocuments(booking.comment).join(', ')
          : String(booking.order_number || '');
        rows.push([
          index + 1,
          companyName,
          formatCsvDate(booking.slot_date),
          time,
          documentNumber,
          booking.comment || ''
        ]);
      });

      // Semicolon delimiters and UTF-8 BOM make the Cyrillic CSV open cleanly in Excel with Russian locale.
      const csvContent = '\uFEFF' + rows.map(row => row.map(csvEscape).join(';')).join('\r\n');
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `obshchiy_reestr_${getBusinessTodayISODate()}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      dateSelectionMode = false;
      selectedExportDates.clear();
      syncExportButton();
      renderCalendar();
    } catch (error) {
      alert(`Не удалось выгрузить общий реестр: ${error?.message || 'ошибка запроса'}`);
    } finally {
      exportRegistryButton?.classList.remove('is-exporting');
      if (exportRegistryButton) exportRegistryButton.disabled = false;
    }
  }

  let currentEditBooking = null;

  const mRegistryFile = document.getElementById('mRegistryFile');
  const mRegistryFileName = document.getElementById('mRegistryFileName');
  const mRegistryEditHint = document.getElementById('mRegistryEditHint');
  if (mRegistryFile && mRegistryFileName) {
    mRegistryFile.addEventListener('change', () => {
      mRegistryFileName.textContent = mRegistryFile.files?.[0]?.name || 'Выбрать новый реестр';
      mRegistryFileName.style.color = mRegistryFile.files?.length ? '#059669' : '#334155';
    });
  }
  const maxActiveDate = new Date(today);
  maxActiveDate.setDate(today.getDate() + 29);

  const renderCalendar = async () => {
    const filterSupplier = document.getElementById('filterSupplier').value.trim();
    const filterDoc = document.getElementById('filterDoc').value.trim();
    const filterSupply = document.getElementById('filterSupplyType').value;
    const filterOrder = document.getElementById('filterOrderType').value;
    const showPast = canViewPastBookings && pastToggle && pastToggle.checked;

    const isSearchActive = filterSupplier !== '' || filterDoc !== '' || filterSupply !== '' || filterOrder !== '' || favoriteFilterActive;

    // Сначала рассчитываем фактический видимый диапазон календаря.
    const startDate = new Date(today);
    let totalDays = 35;
    if (showPast) {
      const firstRequestedDate = new Date(today);
      firstRequestedDate.setDate(firstRequestedDate.getDate() - 30);
      const leadingDays = firstRequestedDate.getDay() === 0 ? 6 : firstRequestedDate.getDay() - 1;
      startDate.setTime(firstRequestedDate.getTime());
      startDate.setDate(startDate.getDate() - leadingDays);
      totalDays = Math.ceil((60 + leadingDays) / 7) * 7;
    } else {
      const diffToMonday = today.getDay() === 0 ? 6 : today.getDay() - 1;
      startDate.setDate(today.getDate() - diffToMonday);
    }

    const toISODate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const rangeFrom = toISODate(startDate);
    const rangeEndDate = new Date(startDate);
    rangeEndDate.setDate(rangeEndDate.getDate() + totalDays - 1);
    const rangeTo = toISODate(rangeEndDate);

    const bookingCountsByDate = new Map();
    const historicalCountsByDate = new Map();
    let bookings = [];
    advisorySnapshot = window.dockslotLoadAdvisory?.loadSnapshot
      ? await window.dockslotLoadAdvisory.loadSnapshot(sb, rangeFrom, rangeTo)
      : null;
    const advisoryDaysByDate = new Map((advisorySnapshot?.days || []).map(item => [String(item.slot_date), item]));

    if (isSearchActive) {
      // Детальные строки нужны только для поиска. Ограничиваем запрос видимым диапазоном.
      let query = sb.from('bookings')
        .select('id, profile_id, slot_date, slot_hour, order_number, order_type, supply_type, supply_types, is_tk, comment, registry_file_url, profiles!inner(company_name, inn)')
        .eq('status', 'active')
        .gte('slot_date', rangeFrom)
        .lte('slot_date', rangeTo);

      if (filterDoc && filterOrder !== 'vzu') query = query.ilike('order_number', `%${filterDoc}%`);
      if (filterOrder && filterOrder !== 'vzu') query = query.eq('order_type', filterOrder);
      if (filterSupplier) query = query.or(`company_name.ilike.%${filterSupplier}%,inn.ilike.%${filterSupplier}%`, { foreignTable: 'profiles' });
      if (filterSupply) query = query.contains('supply_types', JSON.stringify([filterSupply]));
      query = applyFavoriteFilter(query);

      const { data, error } = await query;
      if (error) throw error;
      bookings = (data || []).filter((booking) => filterOrder !== 'vzu' || matchesVzuComment(booking.comment, filterDoc));
      bookings.forEach((booking) => {
        const dateKey = String(booking.slot_date || '');
        if (dateKey) bookingCountsByDate.set(dateKey, (bookingCountsByDate.get(dateKey) || 0) + 1);
      });

      // Search results are filtered; fetch a separate, unfiltered count for past-day load bars.
      const businessTodayISO = getBusinessTodayISODate();
      const yesterday = new Date(`${businessTodayISO}T00:00:00`);
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayISO = toISODate(yesterday);
      const historyTo = rangeTo < yesterdayISO ? rangeTo : yesterdayISO;
      if (rangeFrom <= historyTo) {
        const { data: historyRows, error: historyError } = await sb.from('bookings')
          .select('slot_date')
          .eq('status', 'active')
          .gte('slot_date', rangeFrom)
          .lte('slot_date', historyTo);
        if (historyError) throw historyError;
        (historyRows || []).forEach((row) => {
          const key = String(row.slot_date || '');
          if (key) historicalCountsByDate.set(key, (historicalCountsByDate.get(key) || 0) + 1);
        });
      }
    } else {
      // Для прошедших дней RPC намеренно не используется: серверная функция разрешает
      // только диапазон от бизнес-сегодня. Историю запрашиваем отдельно и только в пределах сетки.
      const businessTodayISO = getBusinessTodayISODate();
      const historyTo = rangeTo < businessTodayISO ? rangeTo : (() => {
        const date = new Date(`${businessTodayISO}T00:00:00`);
        date.setDate(date.getDate() - 1);
        return toISODate(date);
      })();
      const hasHistoryRange = rangeFrom <= historyTo;
      const futureFrom = rangeFrom > businessTodayISO ? rangeFrom : businessTodayISO;
      const hasFutureRange = futureFrom <= rangeTo;

      const tasks = [];
      if (hasHistoryRange) {
        tasks.push((async () => {
          const { data, error } = await sb.from('bookings')
            .select('slot_date')
            .eq('status', 'active')
            .gte('slot_date', rangeFrom)
            .lte('slot_date', historyTo);
          if (error) throw error;
          (data || []).forEach((row) => {
            const key = String(row.slot_date || '');
            if (key) {
              const nextCount = (bookingCountsByDate.get(key) || 0) + 1;
              bookingCountsByDate.set(key, nextCount);
              historicalCountsByDate.set(key, nextCount);
            }
          });
        })());
      }
      if (hasFutureRange) {
        tasks.push((async () => {
          const { data, error } = await sb.rpc('get_calendar_booking_counts', {
            p_from: futureFrom,
            p_to: rangeTo
          });
          if (!error) {
            (data || []).forEach((row) => {
              const key = String(row.slot_date || '');
              if (key) bookingCountsByDate.set(key, Number(row.booking_count) || 0);
            });
            return;
          }

          // Совместимый ограниченный fallback на случай временной ошибки RPC.
          console.warn('[DockSlot calendar] Не удалось получить агрегаты календаря, используем ограниченную выборку:', error.message || error);
          const fallback = await sb.from('bookings')
            .select('slot_date')
            .eq('status', 'active')
            .gte('slot_date', futureFrom)
            .lte('slot_date', rangeTo);
          if (fallback.error) throw fallback.error;
          (fallback.data || []).forEach((row) => {
            const key = String(row.slot_date || '');
            if (key) bookingCountsByDate.set(key, (bookingCountsByDate.get(key) || 0) + 1);
          });
        })());
      }
      await Promise.all(tasks);
    }

    const maxCapacityPerDay =
      (Number(settings.slot_end_hour ?? 16) - Number(settings.slot_start_hour ?? 9) + 1) *
      (Number(settings.slots_per_hour ?? 5) + Number(settings.reserve_slots_per_hour ?? 0));

    const grid = document.getElementById('calendarGrid');
    if (grid) {
      grid.classList.toggle('is-selecting', dateSelectionMode);
      grid.innerHTML = '';
      for (let i = 0; i < totalDays; i++) {
        const d = new Date(startDate);
        d.setDate(startDate.getDate() + i);
        const isoDate = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
        
        const cell = document.createElement('div');
        cell.className = 'day-cell';
        
        const isPastOrFuture = d < today || d > maxActiveDate;
        const jsDay = d.getDay();
        const dbDay = jsDay === 0 ? 7 : jsDay;
        const isAllowedDay = settings.available_days.includes(dbDay);
        
        if (isPastOrFuture || !isAllowedDay) cell.classList.add('inactive');
        const bookingCount = bookingCountsByDate.get(isoDate) || 0;
        if (bookingCount > 0) cell.classList.add('booked', 'has-booking-count');
        const countBadge = bookingCount > 0
          ? `<span class="day-count-badge" aria-label="Записей: ${bookingCount}" title="Записей: ${bookingCount}">${bookingCount > 99 ? '99+' : bookingCount}</span>`
          : '';
        cell.dataset.date = isoDate;
        cell.innerHTML = `<div class="date-text">${d.toLocaleDateString('ru-RU', {day:'2-digit', month:'2-digit'})}</div>${countBadge}`;
        const advisorySettings = advisorySnapshot?.settings || {};
        const historicalItem = isoDate < businessTodayISO
          ? window.dockslotLoadAdvisory?.createHistoricalItem?.(
              historicalCountsByDate.get(isoDate) || 0, maxCapacityPerDay, advisorySettings
            )
          : null;
        window.dockslotLoadAdvisory?.applyCalendarCell(
          cell, advisoryDaysByDate.get(isoDate) || historicalItem, advisorySettings
        );
        if (dateSelectionMode && (isAdmin || isOperator) && bookingCount > 0) {
          const dateCheckbox = document.createElement('input');
          dateCheckbox.type = 'checkbox';
          dateCheckbox.className = 'day-select-check';
          dateCheckbox.checked = selectedExportDates.has(isoDate);
          dateCheckbox.setAttribute('aria-label', `Выбрать ${isoDate} для общего реестра`);
          dateCheckbox.title = 'Включить день в общий реестр';
          dateCheckbox.addEventListener('click', event => event.stopPropagation());
          dateCheckbox.addEventListener('change', event => {
            event.stopPropagation();
            setSelectedExportDate(isoDate, dateCheckbox.checked);
          });
          cell.appendChild(dateCheckbox);
          if (selectedExportDates.has(isoDate)) cell.classList.add('selected-for-export');
        }
        cell.onclick = () => {
          if (dateSelectionMode && (isAdmin || isOperator)) {
            if (bookingCount > 0) setSelectedExportDate(isoDate, !selectedExportDates.has(isoDate));
          } else {
            window.location.href = `admin_day.html?date=${isoDate}`;
          }
        };
        
        grid.appendChild(cell);
      }
      window.dockslotLoadAdvisory?.renderCalendarPanel(grid, advisorySnapshot);
    }

    const listContainer = document.getElementById('upcomingBookingsList');
    if (!listContainer) return;
    listContainer.innerHTML = '';
    
    if (!isSearchActive) {
      for (let i = 0; i < 7; i++) {
        listContainer.innerHTML += `<div class="booking-item empty"><div style="color: #94a3b8; font-size: 13px; font-weight: 500;">Введите параметры поиска</div></div>`;
      }
      return; 
    }

    const upcoming = (bookings || []).filter(b => String(b.slot_date || '') >= businessTodayISO).sort((a, b) => String(a.slot_date).localeCompare(String(b.slot_date)) || a.slot_hour - b.slot_hour).slice(0, 14);

    if (upcoming.length === 0) {
      listContainer.innerHTML = `<div style="grid-column: 1 / -1; color: var(--color-text-muted); font-size: 14px; text-align: center; padding: 20px;">По вашему запросу ничего не найдено.</div>`;
    } else {
      const dict = {}; 
      if (settings.supply_types) {
        settings.supply_types.forEach(st => dict[st.id] = st.name);
      }

      upcoming.forEach(b => {
        const typesArr = b.supply_types?.length ? b.supply_types : [b.supply_type];
        const iconsHtml = typesArr.map(t => {
          const name = dict[t] || t;
          const icon = String(t).toLowerCase() === '3pl'
            ? threeplMarkup
            : escapeHtml(getSupplyIcon(t, name));
          return `<span class="supply-type-token${String(t).toLowerCase() === '3pl' ? ' supply-type-token--3pl' : ''}" title="${escapeHtml(name)}">${icon}</span>`;
        }).join(' ');

        const item = document.createElement('div');
        item.className = 'booking-item';
        
        const dataStr = encodeURIComponent(JSON.stringify({
          id: b.id, profileId: b.profile_id, date: b.slot_date, hour: b.slot_hour, doc: b.order_number,
          sTypesRaw: b.supply_types?.length ? b.supply_types : [b.supply_type], oTypeRaw: b.order_type,
          is_tk: b.is_tk, comment: b.comment, registry_file_url: b.registry_file_url,
          fullCompany: `${b.profiles.company_name} (ИНН: ${b.profiles.inn})`
        }));
        
        const compName = b.profiles.company_name || 'Неизвестно';
        const [bookingYear, bookingMonth, bookingDay] = String(b.slot_date).split('-');
        const dateFormatted = `${bookingDay}.${bookingMonth}.${bookingYear}`;
        const timeFormatted = `${b.slot_hour}:00 - ${b.slot_hour + 1}:00`;
        
        item.innerHTML = `
          <div class="bi-company" title="${escapeHtml(compName)}">${escapeHtml(compName)}</div>
          <div class="bi-top">
            <span>${dateFormatted}</span>
            <span>${timeFormatted}</span>
          </div>
          <div class="bi-bottom">
            <div class="bi-icons">${iconsHtml}</div>
          </div>
        `;
        
        item.onclick = () => openEditModal(dataStr);
        listContainer.appendChild(item);
      });
    }
  };

  const editModal = document.getElementById('editModal');
  const closeEditModalBtn = document.getElementById('closeEditModal');
  if (closeEditModalBtn) closeEditModalBtn.onclick = () => editModal.style.display = 'none';

  function openEditModal(dataStr) {
    const data = JSON.parse(decodeURIComponent(dataStr));
    currentEditBooking = data;
    if (mRegistryFile) {
      mRegistryFile.value = '';
      mRegistryFile.disabled = !canEditRegistryForDate(data.date);
    }
    if (mRegistryFileName) {
      mRegistryFileName.textContent = canEditRegistryForDate(data.date) ? 'Выбрать новый реестр' : 'Редактирование реестра закрыто';
      mRegistryFileName.style.color = canEditRegistryForDate(data.date) ? '#334155' : '#94a3b8';
    }
    if (mRegistryEditHint) {
      mRegistryEditHint.textContent = canEditRegistryForDate(data.date)
        ? 'Реестр можно заменить до конца дня приезда.'
        : 'Срок изменения реестра истёк: разрешено только до конца дня приезда.';
    }
    document.getElementById('mId').value = data.id;
    document.getElementById('mDate').value = data.date;
    const editHour = document.getElementById('mHour');
    if (editHour && !Array.from(editHour.options).some(option => Number(option.value) === Number(data.hour))) {
      const currentOption = document.createElement('option');
      currentOption.value = String(data.hour);
      currentOption.textContent = `${String(data.hour).padStart(2, '0')}:00 - ${String(Number(data.hour) + 1).padStart(2, '0')}:00 (вне стандартного графика)`;
      editHour.appendChild(currentOption);
    }
    if (editHour) editHour.value = String(data.hour);
    document.getElementById('mDoc').value = data.doc;
    document.getElementById('mOrderType').value = ['order', 'upd', 'etrn'].includes(data.oTypeRaw) ? data.oTypeRaw : 'order';
    document.getElementById('mCompany').innerText = data.fullCompany;
    document.getElementById('mIsTk').checked = data.is_tk || false;
    document.getElementById('mComment').value = data.comment || '';
    
    const fileLink = document.getElementById('mFileLink');
    if (fileLink) {
      if (data.registry_file_url) {
        fileLink.removeAttribute('href');
        fileLink.style.display = 'inline-block';
        window.registryStorage.signedUrl(data.registry_file_url).then(url => {
          fileLink.href = url;
          fileLink.target = '_blank';
          fileLink.rel = 'noopener noreferrer';
        }).catch(() => { fileLink.style.display = 'none'; });
      } else {
        fileLink.style.display = 'none';
      }
    }

    const editSupplyGroup = document.getElementById('mSupplyTypesGroup');
    if (data.sTypesRaw.includes('puls_return_be') && editSupplyGroup && !editSupplyGroup.querySelector('input[value="puls_return_be"]')) {
      const integrationType = document.createElement('input');
      integrationType.type = 'checkbox';
      integrationType.value = 'puls_return_be';
      integrationType.checked = true;
      integrationType.hidden = true;
      integrationType.dataset.integrationOnly = 'true';
      editSupplyGroup.appendChild(integrationType);
    }
    document.querySelectorAll('#mSupplyTypesGroup input').forEach(cb => {
      cb.checked = data.sTypesRaw.includes(cb.value);
    });
    
    editModal.style.display = 'flex';
  }

  if (!isViewer) {
    const btnUpdate = document.getElementById('btnUpdate');
    if (btnUpdate) {
      btnUpdate.onclick = async () => {
        if (!confirm('Подтверждаете изменение записи?')) return;
        
        const selectedTypes = Array.from(document.querySelectorAll('#mSupplyTypesGroup input:checked')).map(cb => cb.value);
        if (selectedTypes.length === 0) return alert('Выберите хотя бай один тип поставки');
        const editComment = document.getElementById('mComment').value.trim();
        if (selectedTypes.some(isReturnSupplyType) && !window.DockSlotVzuDocuments?.hasVzuNumber(editComment)) {
          return alert('Для типа поставки «Возврат» требуется указать номер ВзУ в комментарии к записи.');
        }
        if (!validateBookingTextLengths(
          document.getElementById('mDoc').value,
          editComment
        )) return;

        const payload = {
          slot_date: document.getElementById('mDate').value,
          slot_hour: parseInt(document.getElementById('mHour').value),
          order_number: document.getElementById('mDoc').value.trim(),
          supply_types: selectedTypes,
          is_tk: document.getElementById('mIsTk').checked,
          comment: editComment
        };
        // Always send a valid enum member; blank HTML select values must never reach PostgreSQL.
        payload.order_type = resolveOrderTypeForUpdate('mOrderType', currentEditBooking?.oTypeRaw);

        const replacementFile = mRegistryFile?.files?.[0];
        let uploadedRegistryPath = null;
        if (replacementFile) {
          const targetDate = document.getElementById('mDate').value;
          if (!currentEditBooking || !canEditRegistryForDate(currentEditBooking.date) || !canEditRegistryForDate(targetDate)) {
            return alert('Реестр можно изменить только до конца дня приезда.');
          }
          if (!currentEditBooking.profileId) return alert('Не удалось определить владельца записи. Обновите страницу.');
          const safeName = replacementFile.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100);
          const filePath = `${currentEditBooking.profileId}/${Date.now()}_${safeName}`;
          try {
            uploadedRegistryPath = await window.registryStorage.upload(replacementFile, filePath);
            payload.registry_file_url = uploadedRegistryPath;
          } catch (uploadError) {
            alert(`Не удалось загрузить реестр: ${uploadError.message || 'проверьте формат и размер файла'}`);
            return;
          }
        }
        
        const { error } = await sb.from('bookings').update(payload).eq('id', document.getElementById('mId').value);
        if (error) {
          if (uploadedRegistryPath) await sb.storage.from('registries').remove([uploadedRegistryPath]);
          alert('Ошибка обновления: ' + error.message);
        } else { editModal.style.display = 'none'; renderCalendar(); }
      };
    }

    const btnDelete = document.getElementById('btnDelete');
    if (btnDelete) {
      btnDelete.onclick = async () => {
        if (!confirm('ВНИМАНИЕ! Вы точно хотите удалить эту запись поставщика?')) return;
        const { error } = await sb.from('bookings').delete().eq('id', document.getElementById('mId').value);
        if (error) alert('Ошибка удаления: ' + error.message);
        else { editModal.style.display = 'none'; renderCalendar(); }
      };
    }
  }

  const applyBtn = document.getElementById('applyFiltersBtn');
  const resetBtn = document.getElementById('resetFiltersBtn');
  if (applyBtn) applyBtn.onclick = renderCalendar;
  if (resetBtn) resetBtn.onclick = () => {
    document.getElementById('filterSupplier').value = '';
    document.getElementById('filterDoc').value = '';
    document.getElementById('filterSupplyType').value = '';
    document.getElementById('filterOrderType').value = '';
    renderCalendar();
  };
  if (pastToggle) pastToggle.onchange = () => {
    syncPastToggleIcon();
    renderCalendar();
  };
  if (pastToggleIcon && pastToggle && canViewPastBookings) {
    pastToggleIcon.onclick = () => {
      pastToggle.checked = !pastToggle.checked;
      pastToggle.dispatchEvent(new Event('change', { bubbles: true }));
    };
  }
  if (exportRegistryButton && (isAdmin || isOperator)) {
    exportRegistryButton.onclick = async () => {
      if (!dateSelectionMode) {
        dateSelectionMode = true;
        selectedExportDates.clear();
        syncExportButton();
        await renderCalendar();
        return;
      }
      if (selectedExportDates.size > 0) {
        await exportConsolidatedRegistry();
        return;
      }
      // Click again before selecting any date to leave selection mode.
      dateSelectionMode = false;
      selectedExportDates.clear();
      syncExportButton();
      await renderCalendar();
    };
  }

  syncExportButton();
  renderCalendar().then(() => {
    if (!advisoryWatcher && advisorySnapshot?.settings && window.dockslotLoadAdvisory?.watch) {
      advisoryWatcher = window.dockslotLoadAdvisory.watch(sb, () => renderCalendar(), advisorySnapshot.settings);
    }
  }).catch((error) => console.error('Не удалось отрисовать календарь:', error));
});
