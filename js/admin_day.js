document.addEventListener('DOMContentLoaded', async () => {
  const sb = window.supabaseClient;
  if (!sb) return;
  const escapeHtml = window.escapeHtml;
  const urlParams = new URLSearchParams(window.location.search);
  const selectedDate = urlParams.get('date');
  if (!selectedDate) return window.location.href = 'admin_calendar.html';
  const getBusinessTodayISODate = () => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  };
  const canEditRegistryForDate = (dateString) => String(dateString || '') >= getBusinessTodayISODate();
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

  const dateMatch = String(selectedDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  document.getElementById('dateDisplay').innerText = dateMatch ? `${dateMatch[3]}.${dateMatch[2]}.${dateMatch[1]}` : '—';

  // Серверная RLS остаётся основной защитой; клиентская проверка не даёт показывать неверные элементы UI.
  const authProfile = await window.dockslotGetAuthProfile?.();
  const user = authProfile?.user;
  const profile = authProfile?.profile;
  if (!user) return window.location.href = '../index.html';
  if (authProfile?.error || !profile || profile.is_blocked || !['admin', 'super_admin', 'operator', 'viewer'].includes(profile.role)) {
    await sb.auth.signOut();
    return window.location.href = '../index.html';
  }
  const isAdmin = ['admin', 'super_admin'].includes(profile.role);
  const isOperator = profile.role === 'operator';
  const isViewer = profile.role === 'viewer';
  const canUseMessenger = ['admin', 'operator', 'super_admin'].includes(String(profile.role || '').toLowerCase());
  let favoriteFilterActive = false;
  let favoriteSupplierIds = new Set();
  if (isAdmin && window.DockSlotFavorites) {
    try { favoriteSupplierIds = await window.DockSlotFavorites.load(sb, user.id); }
    catch (error) { console.error('Не удалось загрузить избранных поставщиков:', error); }
    window.DockSlotFavorites.createFilterButton(document.getElementById('favoritesFilterMount'), (active) => {
      favoriteFilterActive = active;
      const next = new URL(window.location.href);
      if (active) next.searchParams.set('favorites', '1'); else next.searchParams.delete('favorites');
      window.location.href = next.toString();
    });
    // Сохраняем переключатель при перезагрузке страницы дня.
    const params = new URLSearchParams(window.location.search);
    if (params.get('favorites') === '1') {
      favoriteFilterActive = true;
      const button = document.querySelector('#favoritesFilterMount .favorite-filter-btn');
      if (button) { button.setAttribute('aria-pressed', 'true'); button.classList.add('is-active'); }
    }
  }

  // На странице admin_day кнопка выхода ранее не имела обработчика.
  // Ставим явный обработчик после проверки авторизации и до инициализации страницы.
  const logoutButton = document.getElementById('logoutBtn');
  if (logoutButton && !logoutButton.dataset.logoutBound) {
    logoutButton.dataset.logoutBound = 'true';
    logoutButton.addEventListener('click', async (event) => {
      event.preventDefault();
      if (logoutButton.dataset.loggingOut === 'true') return;
      logoutButton.dataset.loggingOut = 'true';
      logoutButton.setAttribute('aria-busy', 'true');
      try {
        const { error } = await sb.auth.signOut();
        if (error) throw error;
        window.location.replace('../index.html');
      } catch (error) {
        console.error('Не удалось выполнить выход:', error);
        logoutButton.dataset.loggingOut = 'false';
        logoutButton.removeAttribute('aria-busy');
        alert(`Не удалось выйти из системы: ${error.message || 'ошибка авторизации'}`);
      }
    });
  }
  if (isViewer) document.body.classList.add('role-viewer');
  // Load only settings used by this page. gate_count is included in the same
  // fresh response, so the gate dashboard does not need a second app_settings request.
  // Write the shared projection to sessionStorage for calendar.js/day.js, but do not
  // read a cached value here: gate_count must remain fresh when another admin changes it.
  let settingsFetchedFreshly = false;
  async function getSettings() {
    const { data, error } = await sb.from('app_settings')
      .select('slot_start_hour,slot_end_hour,slots_per_hour,reserve_slots_per_hour,available_days,booking_excluded_dates,supply_types,registry_template_url,return_deadline_days,gate_count')
      .eq('id', 1).single();
    if (error) {
      console.warn('Не удалось загрузить настройки страницы дня:', error);
    }
    if (data) {
      settingsFetchedFreshly = true;
      sessionStorage.setItem('app_settings', JSON.stringify(data));
    }
    return data || {};
  }
  const settings = await getSettings();

  const supplyTypes = {};
  if (settings.supply_types) {
    settings.supply_types.forEach(st => supplyTypes[st.id] = st.name);
  }
  const orderTypes = { 'order': 'Заказ', 'upd': 'УПД', 'etrn': 'ЭТрН' };
  const isReturnSupplyType = (value) => String(value || '') !== 'puls_return_be' && (String(value || '').toLocaleLowerCase('ru-RU') === 'return'
    || String(supplyTypes[value] || value || '').toLocaleLowerCase('ru-RU').includes('возврат'));
  const requiresVzuComment = (selectedTypes, comment) => {
    if (!selectedTypes.some(isReturnSupplyType)) return true;
    if (window.DockSlotVzuDocuments?.hasVzuNumber(comment)) return true;
    alert('Для типа поставки «Возврат» требуется указать номер ВзУ в комментарии к записи.');
    return false;
  };

  // Мягкая подсветка заполненности полей «Прибыл», «Убыл» и «Ворота».
  // Статус рассчитывается только по значению поля, независимо от даты записи.
  const fieldCompletionClass = (value) => String(value ?? '').trim() ? 'field-complete' : 'field-missing';
  const refreshFieldCompletionGlow = (input) => {
    if (!input) return;
    input.classList.toggle('field-complete', Boolean(String(input.value ?? '').trim()));
    input.classList.toggle('field-missing', !String(input.value ?? '').trim());
    input.style.borderColor = '';
  };

  // Логика кнопки шаблона в окне СОЗДАНИЯ записи
  const cTemplateBtn = document.getElementById('cDownloadTemplateBtn');
  if (cTemplateBtn) {
    if (settings && settings.registry_template_url) {
      cTemplateBtn.style.display = 'inline-flex';
      cTemplateBtn.removeAttribute('href');
      window.registryStorage.signedUrl(settings.registry_template_url).then(url => {
        cTemplateBtn.href = url;
        cTemplateBtn.target = '_blank';
        cTemplateBtn.rel = 'noopener noreferrer';
      }).catch(() => { cTemplateBtn.style.display = 'none'; });
    } else {
      cTemplateBtn.style.display = 'inline-flex';
      cTemplateBtn.onclick = (e) => {
        e.preventDefault();
        alert('Шаблон реестра еще не загружен администратором в настройках системы.');
      };
    }
  }

  // Обновление названия загруженного файла и цвета текста
  const cRegistryFile = document.getElementById('cRegistryFile');
  const cFileName = document.getElementById('cFileName');
  if (cRegistryFile && cFileName) {
    cRegistryFile.addEventListener('change', (e) => {
      if (e.target.files.length > 0) {
        cFileName.textContent = e.target.files[0].name;
        cFileName.style.color = '#059669';
      } else {
        cFileName.textContent = 'Загрузить реестр';
        cFileName.style.color = '';
      }
    });
  }

  const mRegistryFile = document.getElementById('mRegistryFile');
  const mRegistryFileName = document.getElementById('mRegistryFileName');
  const mRegistryEditHint = document.getElementById('mRegistryEditHint');
  if (mRegistryFile && mRegistryFileName) {
    mRegistryFile.addEventListener('change', () => {
      mRegistryFileName.textContent = mRegistryFile.files?.[0]?.name || 'Выбрать новый реестр';
      mRegistryFileName.style.color = mRegistryFile.files?.length ? '#059669' : '#475569';
    });
  }

  // УМНЫЙ ПОДБОР ИКОНОК ПО НАЗВАНИЮ
  const threepl_markup = `<span class="supply-3pl-mark" aria-label="3PL">3PL</span>`;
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
  const isReserveEligibleTypes = (types) =>
    Array.isArray(types) && types.length === 1 && ['orders_im', '3pl'].includes(String(types[0]));

  // Отрисовка только пиктограмм типов поставки. Название показывается во всплывающей подсказке.
  const fillCheckboxes = (containerId) => {
    const el = document.getElementById(containerId);
    if (!el || !settings.supply_types) return;
    el.replaceChildren();
    settings.supply_types.filter(st => String(st.id) !== 'puls_return_be' && !st.integration_only).forEach(st => {
      const id = String(st.id ?? '');
      const name = String(st.name || 'Тип поставки');
      const label = document.createElement('label');
      label.className = 'checkbox-label';
      label.title = name;
      label.setAttribute('aria-label', name);
      label.setAttribute('data-supply-type-name', name);
      label.style.cssText = 'display:flex; align-items:center; justify-content:center; cursor:pointer; white-space:nowrap;';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = id;
      checkbox.setAttribute('aria-label', name);
      checkbox.title = name;
      checkbox.addEventListener('change', () => label.classList.toggle('is-selected', checkbox.checked));

      const icon = document.createElement('span');
      if (id.toLowerCase() === '3pl') {
        icon.className = 'supply-3pl-mark';
        icon.setAttribute('aria-label', '3PL');
        icon.textContent = '3PL';
      } else {
        icon.className = 'supply-type-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = getSupplyIcon(id, name);
      }

      label.append(checkbox, icon);
      el.appendChild(label);
    });
  };
  fillCheckboxes('mSupplyTypesGroup');
  fillCheckboxes('cSupplyTypesGroup');

  // Логика кастомной кнопки-индикатора ТК
  let isTkEditModal = false;
  const tkEditWrapper = document.getElementById('mTkWrapper');
  const tkEditDot = document.getElementById('mTkDot');
  
  let isTkCreateModal = false;
  const tkCreateWrapper = document.getElementById('cTkWrapper');
  const tkCreateDot = document.getElementById('cTkDot');

  const updateTkDot = (dotElement, isActive) => {
    dotElement.className = isActive ? 'tk-dot-modal active' : 'tk-dot-modal inactive';
  };

  if(tkEditWrapper) {
    tkEditWrapper.onclick = () => {
      if (document.getElementById('mFieldset').disabled) return; 
      isTkEditModal = !isTkEditModal;
      updateTkDot(tkEditDot, isTkEditModal);
    };
  }

  if(tkCreateWrapper) {
    tkCreateWrapper.onclick = () => {
      isTkCreateModal = !isTkCreateModal;
      updateTkDot(tkCreateDot, isTkCreateModal);
    };
  }

  // ОПТИМИЗАЦИЯ: Функция debounce для поиска
  function debounce(func, wait) {
    let timeout;
    return function(...args) {
      clearTimeout(timeout);
      timeout = setTimeout(() => func.apply(this, args), wait);
    };
  }

  // 1. Загрузка данных
  let bookingsQuery = sb
    .from('bookings')
    // created_at is the stable display sequence. Without ORDER BY, PostgREST
    // may return rows in a different order after another user inserts a booking,
    // which moves cards between visual slots and makes gate/time fields appear
    // to belong to another supplier. The values themselves remain on booking.id.
    .select('id, profile_id, slot_date, slot_hour, created_at, order_number, order_type, supply_type, supply_types, arrival_time, departure_time, gate_number, is_tk, comment, registry_file_url, profiles(company_name, inn)')
    .eq('slot_date', selectedDate)
    .eq('status', 'active');
  if (favoriteFilterActive) {
    const ids = [...favoriteSupplierIds];
    bookingsQuery = ids.length ? bookingsQuery.in('profile_id', ids) : bookingsQuery.eq('profile_id', '00000000-0000-0000-0000-000000000000');
  }
  // Stable order within each hour: older bookings keep their visual position;
  // a newly created booking is appended to the next available card of its lane.
  bookingsQuery = bookingsQuery
    .order('slot_hour', { ascending: true })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true });
  const { data: bookings, error: bookingsLoadError } = await bookingsQuery;
  if (bookingsLoadError) {
    console.error('Не удалось загрузить записи выбранного дня:', bookingsLoadError);
    alert('Не удалось загрузить записи выбранного дня. Обновите страницу.');
    return;
  }

  // Оперативный дашборд ворот доступен администраторам и не зависит от фильтра избранных поставщиков.
  const gateDashboard = isAdmin ? document.getElementById('gateOperationsDashboard') : null;
  let gateDashboardBookings = favoriteFilterActive ? [] : (bookings || []);
  let configuredGateCount = 10;
  let gateSettingsReady = false;
  let gateSettingsError = '';
  const normalizeGateKey = (value) => String(value ?? '').trim().toLocaleLowerCase('ru-RU');
  const displayGateValue = (value) => String(value ?? '').trim();
  const formatGateTime = (value) => value ? String(value).slice(0, 5) : '';
  const getGateCompanyName = (booking) => {
    const relation = booking?.profiles;
    const profileRow = Array.isArray(relation) ? relation[0] : relation;
    return String(profileRow?.company_name || 'Неизвестный поставщик');
  };
  const configuredGateLabels = () => Array.from({ length: configuredGateCount }, (_, index) => String(index + 1));
  const configuredGateKey = (value) => {
    const label = displayGateValue(value);
    const match = label.match(/^(?:ворота\s*)?(?:№\s*)?0*(\d+)$/i);
    if (!match) return null;
    const number = Number(match[1]);
    return Number.isInteger(number) && number >= 1 && number <= configuredGateCount ? String(number) : null;
  };

  const renderGateOperationsDashboard = () => {
    if (!gateDashboard) return;
    gateDashboard.hidden = false;

    const busyByGate = new Map();
    const unlistedBusyByGate = new Map();
    const unlistedGateLabels = new Map();
    (gateDashboardBookings || []).forEach((booking) => {
      const rawGateLabel = displayGateValue(booking.gate_number);
      if (!rawGateLabel || booking.departure_time) return;

      const gateKey = configuredGateKey(rawGateLabel);
      const destinationMap = gateKey ? busyByGate : unlistedBusyByGate;
      const destinationKey = gateKey || normalizeGateKey(rawGateLabel);
      if (!destinationMap.has(destinationKey)) destinationMap.set(destinationKey, []);
      if (!gateKey && !unlistedGateLabels.has(destinationKey)) unlistedGateLabels.set(destinationKey, rawGateLabel);
      destinationMap.get(destinationKey).push(booking);
    });

    const allGateLabels = configuredGateLabels();
    const occupiedGates = allGateLabels.filter((label) => busyByGate.has(label));
    const freeGates = allGateLabels.filter((label) => !busyByGate.has(label));
    const busyCountBadge = document.getElementById('gateOpsBusyCountBadge');
    const freeCountBadge = document.getElementById('gateOpsFreeCountBadge');
    const dateNode = document.getElementById('gateOpsDate');
    const updatedNode = document.getElementById('gateOpsUpdated');
    const occupiedList = document.getElementById('gateOpsOccupiedList');
    const freeList = document.getElementById('gateOpsFreeList');
    const footnote = document.getElementById('gateOpsFootnote');
    const unlistedEntries = [...unlistedBusyByGate.entries()].map(([key, entries]) => ({
      key,
      label: unlistedGateLabels.get(key) || key,
      entries
    }));

    if (busyCountBadge) {
      busyCountBadge.textContent = String(occupiedGates.length + unlistedEntries.length);
      busyCountBadge.setAttribute('aria-label', `Количество занятых ворот: ${occupiedGates.length + unlistedEntries.length}`);
    }
    if (freeCountBadge) {
      freeCountBadge.textContent = gateSettingsReady ? String(freeGates.length) : '—';
      freeCountBadge.setAttribute('aria-label', gateSettingsReady ? `Количество свободных ворот: ${freeGates.length}` : 'Количество свободных ворот загружается');
    }
    if (dateNode) dateNode.textContent = document.getElementById('dateDisplay')?.textContent || selectedDate;
    if (updatedNode) {
      const nowLabel = new Intl.DateTimeFormat('ru-RU', {
        timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).format(new Date());
      updatedNode.textContent = `Обновлено ${nowLabel} МСК`;
    }

    const renderOccupiedCard = (gateLabel, entries, outsideDirectory = false) => {
      const conflictClass = entries.length > 1 ? ' is-conflict' : '';
      const entryDescriptions = entries.map((booking) => {
        const arrival = formatGateTime(booking.arrival_time);
        const hasSlotHour = booking.slot_hour !== null && booking.slot_hour !== undefined && String(booking.slot_hour).trim() !== '';
        const slotHour = hasSlotHour && Number.isFinite(Number(booking.slot_hour)) ? `${String(booking.slot_hour).padStart(2, '0')}:00` : '—';
        const company = getGateCompanyName(booking);
        const timeLabel = arrival ? `прибыл ${arrival}` : `ожидается ${slotHour}`;
        return `${company} · ${timeLabel}`;
      });
      const fullDescription = entryDescriptions.join(' / ');
      const firstBooking = entries[0] || {};
      const firstArrival = formatGateTime(firstBooking.arrival_time);
      const hasFirstSlotHour = firstBooking.slot_hour !== null && firstBooking.slot_hour !== undefined && String(firstBooking.slot_hour).trim() !== '';
      const firstSlotHour = hasFirstSlotHour && Number.isFinite(Number(firstBooking.slot_hour)) ? `${String(firstBooking.slot_hour).padStart(2, '0')}:00` : '—';
      const timeLabel = entries.length > 1
        ? `Конфликт · ${entries.length}`
        : (firstArrival ? `Прибыл ${firstArrival}` : `Слот ${firstSlotHour}`);
      const compactCompanyLine = entries.length > 1
        ? fullDescription
        : getGateCompanyName(firstBooking);
      return `<article class="gate-ops-gate-card is-busy${conflictClass}${outsideDirectory ? ' is-outside-directory' : ''}" title="${escapeHtml(fullDescription)}" aria-label="Ворота ${escapeHtml(gateLabel)}: ${escapeHtml(fullDescription)}"><div class="gate-ops-gate-card-head"><strong>Ворота ${escapeHtml(gateLabel)}</strong></div><div class="gate-ops-card-time">${escapeHtml(timeLabel)}</div><div class="gate-ops-card-summary">${escapeHtml(compactCompanyLine)}</div></article>`;
    };

    if (occupiedList) {
      const configuredCards = occupiedGates.map((gateLabel) => renderOccupiedCard(gateLabel, busyByGate.get(gateLabel) || []));
      const unlistedCards = unlistedEntries
        .sort((a, b) => a.label.localeCompare(b.label, 'ru-RU', { numeric: true, sensitivity: 'base' }))
        .map(({ label, entries }) => renderOccupiedCard(label, entries, true));
      const cards = [...configuredCards, ...unlistedCards];
      occupiedList.innerHTML = cards.length ? cards.join('') : '<div class="gate-ops-empty">Сейчас нет занятых ворот.</div>';
    }

    if (freeList) {
      if (!gateSettingsReady) {
        freeList.innerHTML = '<div class="gate-ops-empty">Загрузка справочника ворот…</div>';
      } else if (!freeGates.length) {
        freeList.innerHTML = '<div class="gate-ops-empty">Свободных ворот нет.</div>';
      } else {
        freeList.innerHTML = freeGates.map((gateLabel) => `<span class="gate-ops-free-chip"><span class="gate-ops-free-dot"></span>Ворота ${escapeHtml(gateLabel)}</span>`).join('');
      }
    }

    if (footnote) {
      if (gateSettingsError) {
        footnote.textContent = `Не удалось прочитать настройку количества ворот; временно используется значение по умолчанию: ${configuredGateCount}. Проверьте применение миграции gate_count.`;
      } else if (unlistedEntries.length) {
        const outsideLabels = unlistedEntries
          .map(({ label }) => label)
          .sort((a, b) => a.localeCompare(b, 'ru-RU', { numeric: true, sensitivity: 'base' }))
          .map((label) => `«${label}»`).join(', ');
        footnote.textContent = `Справочник включает ворота 1–${configuredGateCount}. Внимание: активные назначения вне справочника (${outsideLabels}) показаны отдельно; проверьте номера ворот. Ворота освобождаются после фиксации времени убытия.`;
      } else {
        footnote.textContent = `Справочник включает ворота 1–${configuredGateCount}. Ворота считаются занятыми до фиксации времени убытия. Данные обновляются автоматически каждые 30 секунд.`;
      }
    }
  };

  const initializeGateSettings = async () => {
    if (!gateDashboard) return;
    let gateCountValue = settingsFetchedFreshly ? settings.gate_count : null;
    if (!settingsFetchedFreshly) {
      // On a warm shared settings cache, preserve the previous fresh gate_count read
      // without re-downloading the rest of app_settings.
      const { data, error } = await sb.from('app_settings').select('gate_count').eq('id', 1).maybeSingle();
      if (error) {
        gateSettingsError = error.message || 'Не удалось прочитать gate_count';
        console.warn('Не удалось загрузить количество ворот из настроек:', error);
      } else {
        gateCountValue = data?.gate_count;
        gateSettingsError = '';
      }
    } else {
      gateSettingsError = '';
    }
    if (gateSettingsError) {
      configuredGateCount = 10;
    } else {
      const value = Number(gateCountValue ?? 10);
      configuredGateCount = Number.isInteger(value) && value >= 1 && value <= 10 ? value : 10;
    }
    gateSettingsReady = true;
    renderGateOperationsDashboard();
  };

  let gateDashboardRefreshInFlight = false;
  const refreshGateOperationsDashboard = async () => {
    if (!gateDashboard || gateDashboardRefreshInFlight) return;
    gateDashboardRefreshInFlight = true;
    try {
      const { data, error } = await sb.from('bookings')
        .select('id, slot_hour, gate_number, arrival_time, departure_time, profiles(company_name)')
        .eq('slot_date', selectedDate)
        .eq('status', 'active');
      if (error) {
        console.warn('Не удалось обновить оперативную информацию по воротам:', error.message);
        return;
      }
      gateDashboardBookings = data || [];
      renderGateOperationsDashboard();
    } finally {
      gateDashboardRefreshInFlight = false;
    }
  };

  if (gateDashboard) {
    renderGateOperationsDashboard();
    initializeGateSettings();
    if (favoriteFilterActive) refreshGateOperationsDashboard();
    // Любые изменения ворот/прибытия/убытия и числа ворот попадут в сводку без перезагрузки страницы.
    // Gate count is configuration, not live operational data. Read it once
    // when the dashboard opens; keep the 30-second refresh for live occupancy.
    // If an administrator changes the configured gate count, reopening this
    // day view loads the new value without repeatedly fetching app_settings.
    window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        refreshGateOperationsDashboard();
      }
    }, 30000);
  }

  const advisorySnapshot = window.dockslotLoadAdvisory?.loadSnapshot
    ? await window.dockslotLoadAdvisory.loadSnapshot(sb, selectedDate, selectedDate)
    : null;
  const advisorySettings = advisorySnapshot?.settings || {};
  const advisoryDay = (advisorySnapshot?.days || []).find(item => String(item.slot_date) === String(selectedDate));
  const advisoryHoursByHour = new Map((advisorySnapshot?.hours || []).map(item => [Number(item.slot_hour), item]));
  window.dockslotLoadAdvisory?.renderDayDetail(document.getElementById('loadAdvisoryDayDetail'), advisoryDay, advisorySettings);

  let verifiedBookingIds = new Set();
  if (isAdmin && (bookings || []).length) {
    const { data: verificationRows, error: verificationError } = await sb.from('booking_verification')
      .select('booking_id, verified').in('booking_id', bookings.map(b => b.id));
    if (verificationError) console.warn('Не удалось загрузить верификацию:', verificationError.message);
    verifiedBookingIds = new Set((verificationRows || []).filter(v => v.verified).map(v => String(v.booking_id)));
  }
  let allProfiles = [];
  let selectedSupplier = null;
  let currentEditBooking = null;
  // Слот не должен меняться при сохранении реестра или других полей.
  // slot_hour отправляется только после явного изменения пользователем.
  let editHourWasChanged = false;

  if (!isViewer) {
    const { data: profilesData } = await sb.from('profiles').select('id, company_name, inn').eq('role', 'supplier');
    if (profilesData) allProfiles = profilesData;

    const searchInput = document.getElementById('cSupplierSearch');
    if (searchInput) {
      searchInput.removeAttribute('list'); 
      const resultsContainer = document.createElement('div');
      resultsContainer.style.cssText = 'position: absolute; background: #fff; border: 1px solid #cbd5e1; border-radius: 4px; max-height: 200px; overflow-y: auto; width: 100%; z-index: 99999; box-shadow: 0 4px 10px rgba(0,0,0,0.1); display: none; margin-top: 4px; left: 0; box-sizing: border-box;';
      searchInput.parentElement.style.position = 'relative';
      searchInput.parentElement.appendChild(resultsContainer);

      const performSearch = (val) => {
        resultsContainer.replaceChildren();
        selectedSupplier = null;
        if (!val) {
          resultsContainer.style.display = 'none';
          return;
        }
        const matches = allProfiles.filter(p => 
          (p.company_name && p.company_name.toLowerCase().includes(val)) || 
          (p.inn && p.inn.toLowerCase().includes(val))
        );
        if (matches.length > 0) {
          matches.forEach(p => {
            const item = document.createElement('div');
            item.style.cssText = 'padding: 10px 12px; cursor: pointer; border-bottom: 1px solid #f1f5f9; font-size: 14px; transition: 0.2s;';
            const company = document.createElement('strong');
            company.style.color = '#1e293b';
            company.textContent = p.company_name || 'Без названия';
            const inn = document.createElement('div');
            inn.style.cssText = 'color:#64748b; font-size:12px;';
            inn.textContent = `ИНН: ${p.inn || 'Не указан'}`;
            item.append(company, inn);
            item.onmouseover = () => item.style.background = '#f8fafc';
            item.onmouseout = () => item.style.background = '#fff';
            item.onclick = () => {
              searchInput.value = `${p.company_name} (ИНН: ${p.inn})`;
              selectedSupplier = p;
              resultsContainer.style.display = 'none';
            };
            resultsContainer.appendChild(item);
          });
          resultsContainer.style.display = 'block';
        } else {
          const noResults = document.createElement('div');
          noResults.style.cssText = 'padding: 10px; color: #ef4444; font-size: 13px; text-align: center;';
          noResults.textContent = 'Поставщик не найден';
          resultsContainer.appendChild(noResults);
          resultsContainer.style.display = 'block';
        }
      };

      // Применяем debounce к поиску
      const debouncedSearch = debounce((e) => performSearch(e.target.value.toLowerCase().trim()), 300);
      searchInput.addEventListener('input', debouncedSearch);

      document.addEventListener('click', (e) => {
        if (e.target !== searchInput && e.target !== resultsContainer) resultsContainer.style.display = 'none';
      });
    }
  }

  const container = document.getElementById('hoursContainer');
  container.innerHTML = '';
  
  // 2. ОТРИСОВКА СЕТКИ
  const startHour = settings.slot_start_hour ?? 9;
  const endHour = settings.slot_end_hour ?? 17;
  const standardHours = Array.from({ length: Math.max(0, endHour - startHour + 1) }, (_, index) => startHour + index);
  const extraPulsHours = [...new Set((bookings || [])
    .filter(b => isPulsReturnBooking(b))
    .map(b => Number(b.slot_hour))
    .filter(hour => Number.isInteger(hour) && (hour < startHour || hour > endHour)))].sort((a, b) => a - b);
  const visibleHours = [...new Set([...standardHours, ...extraPulsHours])].sort((a, b) => a - b);

  for (const hour of visibleHours) {
    const isPulsExtraHour = hour < startHour || hour > endHour;
    const hourBookings = (bookings || [])
      .filter(b => Number(b.slot_hour) === hour && (!isPulsExtraHour || isPulsReturnBooking(b)))
      .slice()
      // Defensive client-side ordering keeps the same result even if the source
      // later changes or a local transformation reorders the response array.
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))
        || String(a.id || '').localeCompare(String(b.id || '')));
    const block = document.createElement('div');
    block.className = `hour-block${isPulsExtraHour ? ' puls-extra-hour-block' : ''}`;
    block.dataset.slotHour = String(hour);
    
    let reserveCards = [];
    let mainCards = [];

    hourBookings.forEach(b => {
      const types = b.supply_types?.length ? b.supply_types : [b.supply_type];
      const isReserveOnly = isReserveEligibleTypes(types);
      if (isReserveOnly && reserveCards.length < (settings.reserve_slots_per_hour || 3)) {
        reserveCards.push(b);
      } else {
        mainCards.push(b);
      }
    });

    let cardsHtml = '';
    const limitMain = settings.slots_per_hour || 5;
    const limitRes = settings.reserve_slots_per_hour || 3;

    const generateBookedCardHtml = (b, cssClass) => {
      const typesArr = b.supply_types?.length ? b.supply_types : [b.supply_type];
      const iconsHtml = typesArr.map(t => {
        const title = supplyTypes[t] || t;
        const icon = String(t).toLowerCase() === '3pl'
          ? threepl_markup
          : escapeHtml(getSupplyIcon(t, title));
        return `<span class="supply-type-token${String(t).toLowerCase() === '3pl' ? ' supply-type-token--3pl' : ''}" title="${escapeHtml(title)}">${icon}</span>`;
      }).join(' ');
      const threeplCardClass = typesArr.some(t => String(t).toLowerCase() === '3pl') ? ' supply-3pl-booked' : '';

      const compName = b.profiles?.company_name || 'Неизвестно';
      const tkHtml = b.is_tk ? `<div class="tk-dot" title="Транспортная компания (ТК)"></div>` : `<div style="width:10px;"></div>`;
      const isBookingVerified = verifiedBookingIds.has(String(b.id));
      const verifyHtml = isAdmin ? `<button type="button" class="booking-verify ${isBookingVerified ? 'is-verified' : 'is-unverified'}" data-verify-booking="${escapeHtml(b.id)}" title="${isBookingVerified ? 'Запись верифицирована' : 'Запись не верифицирована'}" aria-label="${isBookingVerified ? 'Запись верифицирована' : 'Запись не верифицирована'}">${isBookingVerified ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="m9 15 2 2 4-4"/></svg>' : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 11v4"/><path d="M12 18h.01"/></svg>'}</button>` : '';

      const chatLinkHtml = canUseMessenger ? `<button type="button" class="ak-chat-booking-link is-disabled" data-chat-booking-link="${escapeHtml(b.id)}" title="Нет адресного сообщения по этой записи" aria-label="Нет адресного сообщения по этой записи" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 11.4a8.5 8.5 0 0 1-8.7 8.1 9.5 9.5 0 0 1-3.8-.8L3 20l1.4-4.3a7.8 7.8 0 0 1-1.1-4.3A8.5 8.5 0 0 1 12 3a8.5 8.5 0 0 1 8.5 8.4Z"/><path d="M8 11.5h.1m3.9 0h.1m3.9 0h.1"/></svg></button>` : '';

      const dataStr = encodeURIComponent(JSON.stringify({
        id: b.id, profileId: b.profile_id, slotDate: b.slot_date, hour: b.slot_hour, doc: b.order_number, createdAt: b.created_at,
        sTypesRaw: b.supply_types?.length ? b.supply_types : [b.supply_type], oTypeRaw: b.order_type,
        fullCompany: `${compName} (ИНН: ${b.profiles?.inn || ''})`,
        is_tk: b.is_tk, comment: b.comment, registry_file_url: b.registry_file_url
      }));

      return `
        <div class="slot-box ${cssClass}${threeplCardClass}" data-info="${dataStr}" data-chat-booking-id="${escapeHtml(b.id)}">
          <div class="sb-header"><div class="sb-title" title="${escapeHtml(compName)}">${escapeHtml(compName)}</div><button class="btn-dots" type="button" aria-label="Детали записи">⋮</button></div>
          <div class="sb-icons"><div style="display:flex; gap:4px; font-size:16px;">${iconsHtml}</div><div class="sb-status-icons"><span class="sb-booking-actions">${verifyHtml}${chatLinkHtml}</span>${tkHtml}</div></div>
          <div class="card-actions" data-id="${escapeHtml(b.id)}">
            <div class="inline-input-group"><label>Приб.</label><input type="time" class="inline-arr viewer-disable ${fieldCompletionClass(b.arrival_time ? b.arrival_time.substring(0,5) : '')}" value="${escapeHtml(b.arrival_time ? b.arrival_time.substring(0,5) : '')}"></div>
            <div class="inline-input-group"><label>Убыл</label><input type="time" class="inline-dep viewer-disable ${fieldCompletionClass(b.departure_time ? b.departure_time.substring(0,5) : '')}" value="${escapeHtml(b.departure_time ? b.departure_time.substring(0,5) : '')}"></div>
            <div class="inline-input-group"><label>Вор.</label><input type="text" class="inline-gate viewer-disable ${fieldCompletionClass(b.gate_number || '')}" value="${escapeHtml(b.gate_number || '')}"></div>
          </div>
        </div>`;
    };

    if (isPulsExtraHour) {
      // Extra-hour rows are display-only and contain only PULSE return-from-BE records.
      hourBookings.forEach(b => { cardsHtml += generateBookedCardHtml(b, 'main-booked puls-extra-booked'); });
    } else {
      for(let i=0; i<limitMain; i++) {
        if (mainCards[i]) cardsHtml += generateBookedCardHtml(mainCards[i], 'main-booked');
        else cardsHtml += `<div class="slot-box main-empty sb-empty ${isViewer ? 'viewer-hide' : ''}" data-hour="${hour}"><div class="sb-empty-text">+ Осн. слот<br><span style="font-size:11px; font-weight:normal;">Свободно</span></div></div>`;
      }

      for(let i=0; i<limitRes; i++) {
        if (reserveCards[i]) cardsHtml += generateBookedCardHtml(reserveCards[i], 'res-booked');
        else cardsHtml += `<div class="slot-box res-empty sb-empty ${isViewer ? 'viewer-hide' : ''}" data-hour="${hour}"><div class="sb-empty-text">+ Резерв<br><span style="font-size:11px; font-weight:normal;">Только ИМ и 3PL</span></div></div>`;
      }
    }

    const totalBookingsForHour = hourBookings.length;
    const hourCountBadge = totalBookingsForHour > 0
      ? `<span class="hour-count-badge" aria-label="Записей: ${totalBookingsForHour}" title="Записей: ${totalBookingsForHour}">${totalBookingsForHour > 99 ? '99+' : totalBookingsForHour}</span>`
      : '';
    block.innerHTML = `<div class="hour-header"><span class="hour-period-label">${hour}:00 - ${hour+1}:00${isPulsExtraHour ? ' · возврат с БЕ' : ''}</span>${hourCountBadge}</div><div class="cards-grid">${cardsHtml}</div>`;
    window.dockslotLoadAdvisory?.applyHourCard(block, advisoryHoursByHour.get(Number(hour)), advisorySettings);
    container.appendChild(block);
  }

  if (advisorySnapshot?.settings && window.dockslotLoadAdvisory?.watch) {
    window.dockslotLoadAdvisory.watch(sb, async () => {
      const fresh = await window.dockslotLoadAdvisory.loadSnapshot(sb, selectedDate, selectedDate);
      const freshSettings = fresh?.settings || {};
      const freshDay = (fresh?.days || []).find(item => String(item.slot_date) === String(selectedDate));
      const freshHours = new Map((fresh?.hours || []).map(item => [Number(item.slot_hour), item]));
      window.dockslotLoadAdvisory.renderDayDetail(document.getElementById('loadAdvisoryDayDetail'), freshDay, freshSettings);
      container.querySelectorAll('.hour-block[data-slot-hour]').forEach((block) => {
        window.dockslotLoadAdvisory.applyHourCard(block, freshHours.get(Number(block.dataset.slotHour)), freshSettings);
      });
    }, advisorySettings);
  }

  const paintVerificationButton = (button, verified) => {
    button.classList.toggle('is-verified', Boolean(verified));
    button.classList.toggle('is-unverified', !verified);
    button.innerHTML = verified
      ? '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="m9 15 2 2 4-4"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 11v4"/><path d="M12 18h.01"/></svg>';
    button.title = verified ? 'Запись верифицирована' : 'Запись не верифицирована';
    button.setAttribute('aria-label', button.title);
  };

  if (isAdmin && (bookings || []).length) {
    // Subscribe only to verification rows belonging to the currently displayed day.
    // Realtime `in` filters accept up to 100 values, so split unusually busy days
    // into chunks without falling back to a global table subscription.
    const verificationIds = [...new Set((bookings || []).map((booking) => String(booking.id)))];
    const invalidIds = verificationIds.filter((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
    if (invalidIds.length) console.warn('Realtime верификации: обнаружены некорректные ID записей; часть подписок пропущена.');
    const validVerificationIds = verificationIds.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
    const verificationChannels = [];
    const handleVerificationChange = (payload) => {
      // DELETE payloads carry the previous row in `old`; `new` may be an empty object.
      const row = payload.eventType === 'DELETE' ? payload.old : payload.new;
      const bookingId = row?.booking_id == null ? '' : String(row.booking_id);
      if (!bookingId || !(bookings || []).some((booking) => String(booking.id) === bookingId)) return;
      const verified = payload.eventType !== 'DELETE' && payload.new?.verified === true;
      if (verified) verifiedBookingIds.add(bookingId);
      else verifiedBookingIds.delete(bookingId);
      container.querySelectorAll('[data-verify-booking]').forEach((button) => {
        if (String(button.dataset.verifyBooking) === bookingId) paintVerificationButton(button, verified);
      });
    };
    for (let offset = 0; offset < validVerificationIds.length; offset += 100) {
      const chunk = validVerificationIds.slice(offset, offset + 100);
      const verificationChannel = sb
        .channel(`dockslot-verification-day-${user.id}-${selectedDate}-${Math.floor(offset / 100)}`)
        .on('postgres_changes', {
          event: '*', schema: 'public', table: 'booking_verification',
          filter: `booking_id=in.(${chunk.join(',')})`
        }, handleVerificationChange)
        .subscribe((status) => {
          if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            console.warn('Realtime верификации временно недоступен:', status);
          }
        });
      verificationChannels.push(verificationChannel);
    }
    window.addEventListener('pagehide', () => {
      verificationChannels.forEach((channel) => sb.removeChannel(channel));
    }, { once: true });

    container.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-verify-booking]');
      if (!button) return;
      const bookingId = button.dataset.verifyBooking;
      const currentlyVerified = button.classList.contains('is-verified');
      button.disabled = true;
      try {
        // Check the server state before changing it. A stale second administrator
        // receives the current state instead of reversing another person's action.
        const { data: currentRow, error: readError } = await sb
          .from('booking_verification')
          .select('verified')
          .eq('booking_id', bookingId)
          .maybeSingle();
        if (readError) throw readError;
        const serverVerified = Boolean(currentRow?.verified);
        if (serverVerified !== currentlyVerified) {
          if (serverVerified) verifiedBookingIds.add(String(bookingId));
          else verifiedBookingIds.delete(String(bookingId));
          paintVerificationButton(button, serverVerified);
          alert('Другой администратор уже изменил статус. Состояние записи обновлено.');
          return;
        }

        if (serverVerified) {
          const { error } = await sb.from('booking_verification').delete().eq('booking_id', bookingId);
          if (error) throw error;
          verifiedBookingIds.delete(String(bookingId));
          paintVerificationButton(button, false);
        } else {
          const { error } = await sb.from('booking_verification').upsert({ booking_id: bookingId, verified: true, verified_by: user.id, verified_at: new Date().toISOString() }, { onConflict: 'booking_id' });
          if (error) throw error;
          verifiedBookingIds.add(String(bookingId));
          paintVerificationButton(button, true);
        }
      } catch (error) { alert('Не удалось изменить верификацию: ' + error.message); }
      finally { button.disabled = false; }
    });
  }

  if (!isViewer) {
    container.addEventListener('change', async (e) => {
      if (!e.target.classList.contains('inline-gate') && !e.target.classList.contains('inline-arr') && !e.target.classList.contains('inline-dep')) return;

      const id = e.target.closest('.card-actions').dataset.id;
      const booking = (bookings || []).find(row => String(row.id) === String(id));
      const fieldName = e.target.classList.contains('inline-gate') ? 'gate_number' : (e.target.classList.contains('inline-arr') ? 'arrival_time' : 'departure_time');
      const previousValue = booking ? (booking[fieldName] == null ? '' : String(booking[fieldName]).substring(0, 5)) : '';
      const rawValue = e.target.value.trim();
      const valueToSave = e.target.type === 'time' && rawValue ? rawValue + ':00' : (rawValue || null);
      const proposedGate = fieldName === 'gate_number' ? rawValue : String(booking?.gate_number || '').trim();
      const proposedDeparture = fieldName === 'departure_time' ? rawValue : (booking?.departure_time || '');

      // Client pre-check improves feedback; the database trigger remains authoritative for concurrency/API calls.
      if (proposedGate && !proposedDeparture) {
        const normalizedGate = proposedGate.toLocaleLowerCase('ru-RU');
        const conflict = (bookings || []).find(row =>
          String(row.id) !== String(id) &&
          String(row.gate_number || '').trim().toLocaleLowerCase('ru-RU') === normalizedGate &&
          !row.departure_time
        );
        if (conflict) {
          alert(`Ворота ${proposedGate} уже заняты другой поставкой. После указания времени убытия ворота освободятся.`);
          e.target.value = previousValue;
          refreshFieldCompletionGlow(e.target);
          return;
        }
      }

      e.target.style.borderColor = '#3b82f6';
      const { error } = await sb.from('bookings').update({ [fieldName]: valueToSave }).eq('id', id);
      if (error) {
        alert(`Не удалось сохранить изменение: ${error.message}`);
        e.target.value = previousValue;
      } else if (booking) {
        booking[fieldName] = valueToSave;
        if (gateDashboard) {
          const dashboardBooking = (gateDashboardBookings || []).find((row) => String(row.id) === String(id));
          if (dashboardBooking) {
            dashboardBooking[fieldName] = valueToSave;
            if (fieldName === 'gate_number') rememberGate(valueToSave);
            renderGateOperationsDashboard();
          }
        }
        const { error: syncError } = await sb.functions.invoke('dockslot-puls-sync', {
          body: { action: 'upsert', booking_id: id }
        });
        if (syncError) console.error('[PULSE sync] Не удалось передать изменение поля:', syncError.message);
      }
      // Снимаем временный цвет сохранения и применяем статус по фактическому значению.
      refreshFieldCompletionGlow(e.target);
    });
  }

  const editModal = document.getElementById('editModal');
  const createModal = document.getElementById('createModal');
  document.getElementById('closeEditModal').onclick = () => editModal.style.display = 'none';
  document.getElementById('closeCreateModal').onclick = () => createModal.style.display = 'none';

  const btnHistoryIcon = document.getElementById('btnHistoryIcon');
  const btnEditIcon = document.getElementById('btnEditIcon');
  const btnSaveIcon = document.getElementById('btnSaveIcon');
  const btnDeleteIcon = document.getElementById('btnDeleteIcon');
  const fieldset = document.getElementById('mFieldset');
  const bookingHistoryModal = document.getElementById('bookingHistoryModal');
  const bookingHistoryState = document.getElementById('bookingHistoryState');
  const bookingHistoryList = document.getElementById('bookingHistoryList');
  const bookingHistoryNote = document.getElementById('bookingHistoryNote');
  const bookingHistorySubtitle = document.getElementById('bookingHistorySubtitle');
  const canViewBookingHistory = ['admin', 'super_admin', 'operator'].includes(String(profile.role || '').toLowerCase());
  let bookingHistoryRequestId = 0;

  if (btnHistoryIcon && !canViewBookingHistory) btnHistoryIcon.style.display = 'none';

  const closeBookingHistoryModal = () => {
    bookingHistoryRequestId += 1;
    if (bookingHistoryModal) bookingHistoryModal.style.display = 'none';
    if (btnHistoryIcon) btnHistoryIcon.disabled = false;
  };
  document.getElementById('closeBookingHistory')?.addEventListener('click', closeBookingHistoryModal);
  bookingHistoryModal?.addEventListener('click', (event) => {
    if (event.target === bookingHistoryModal) closeBookingHistoryModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && bookingHistoryModal?.style.display === 'flex') closeBookingHistoryModal();
  });

  const bookingHistoryRoleLabel = (role) => ({
    admin: 'Администратор', super_admin: 'Суперадминистратор', operator: 'Диспетчер', supplier: 'Поставщик', viewer: 'Наблюдатель', service: 'Системная операция'
  }[String(role || '').toLowerCase()] || 'Пользователь');
  const bookingHistoryFieldLabel = (key) => ({
    profile_id: 'Поставщик', slot_date: 'Дата приезда', slot_hour: 'Время слота', order_number: 'Номер документа',
    order_type: 'Тип документа', supply_type: 'Тип поставки', supply_types: 'Типы поставки', is_tk: 'Транспортная компания',
    comment: 'Комментарий', status: 'Статус', arrival_time: 'Время прибытия', departure_time: 'Время убытия',
    gate_number: 'Ворота', registry_file_url: 'Реестр'
  }[key] || key);
  const formatBookingHistoryValue = (key, value) => {
    if (value === null || value === undefined || value === '') return '—';
    if (key === 'registry_file_url') return value ? 'Файл прикреплён' : 'Файл отсутствует';
    if (key === 'profile_id') return 'Поставщик изменён';
    if (key === 'is_tk') return value ? 'Да' : 'Нет';
    if (key === 'slot_date' && /^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
      const [, year, month, day] = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/) || [];
      return day ? `${day}.${month}.${year}` : String(value);
    }
    if (key === 'slot_hour' && Number.isFinite(Number(value))) return `${String(value).padStart(2, '0')}:00`;
    if (key === 'arrival_time' || key === 'departure_time') return String(value).slice(0, 5);
    if (key === 'order_type') return ({ order: 'Заказ', upd: 'УПД', etrn: 'ЭТрН' })[value] || String(value);
    if (key === 'supply_types' && Array.isArray(value)) return value.map((item) => supplyTypes[item] || item).join(', ') || '—';
    if (key === 'supply_type') return supplyTypes[value] || String(value);
    if (Array.isArray(value)) return value.join(', ');
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  };
  const formatBookingHistoryTimestamp = (value) => {
    if (!value) return 'Время неизвестно';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Время неизвестно';
    return new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).format(date);
  };
  const makeBookingHistoryChange = (container, key, oldValue, newValue) => {
    const row = document.createElement('div');
    row.className = 'booking-history-change';
    const label = document.createElement('span');
    label.className = 'booking-history-change-label';
    label.textContent = bookingHistoryFieldLabel(key);
    const values = document.createElement('span');
    values.className = 'booking-history-change-value';
    if (key === 'profile_id') {
      values.textContent = 'Поставщик изменён';
    } else {
      const oldNode = document.createElement('span');
      oldNode.className = 'booking-history-change-old';
      oldNode.textContent = formatBookingHistoryValue(key, oldValue);
      const arrow = document.createTextNode(' → ');
      const newNode = document.createElement('span');
      newNode.className = 'booking-history-change-new';
      newNode.textContent = formatBookingHistoryValue(key, newValue);
      values.append(oldNode, arrow, newNode);
    }
    row.append(label, values);
    container.appendChild(row);
  };

  const renderBookingHistory = (rows, bookingData) => {
    bookingHistoryList.innerHTML = '';
    const events = Array.isArray(rows) ? [...rows] : [];
    // Pre-migration rows have a reliable created_at but no audit actor. Show that fact
    // without inventing an author; subsequent changes are still shown from the audit table.
    if (!events.some((item) => item.event_type === 'create') && bookingData?.createdAt) {
      events.push({
        event_type: 'legacy_create', created_at: bookingData.createdAt,
        actor_name: 'Автор не сохранён в прежней версии', actor_role: '', event_source: 'legacy',
        booking_snapshot: { order_number: bookingData.doc || '', slot_date: bookingData.slotDate || '', slot_hour: bookingData.hour }
      });
    }
    events.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());

    if (!events.length) {
      bookingHistoryState.textContent = 'Для этой записи пока нет событий истории.';
      bookingHistoryState.hidden = false;
      return;
    }
    bookingHistoryState.hidden = true;

    events.forEach((event) => {
      const card = document.createElement('article');
      card.className = 'booking-history-event';
      const head = document.createElement('div');
      head.className = 'booking-history-event-head';
      const title = document.createElement('div');
      title.className = 'booking-history-event-title';
      title.textContent = ({
        create: 'Запись создана', legacy_create: 'Запись создана', update: 'Изменение записи', delete: 'Запись удалена'
      })[event.event_type] || 'Событие записи';
      const time = document.createElement('time');
      time.className = 'booking-history-event-time';
      time.textContent = formatBookingHistoryTimestamp(event.created_at);
      head.append(title, time);
      card.appendChild(head);

      const actor = document.createElement('div');
      actor.className = 'booking-history-event-actor';
      const actorName = String(event.actor_name || (event.event_source === 'legacy' ? 'Автор неизвестен' : 'Пользователь не определён'));
      const roleLabel = event.actor_role && event.actor_role !== 'service' ? ` · ${bookingHistoryRoleLabel(event.actor_role)}` : '';
      actor.textContent = `Кто: ${actorName}${roleLabel}`;
      card.appendChild(actor);

      const details = document.createElement('div');
      details.className = 'booking-history-changes';
      let detailCount = 0;
      if (event.event_type === 'update' && event.changed_fields && typeof event.changed_fields === 'object') {
        Object.entries(event.changed_fields).forEach(([key, change]) => {
          if (!change || typeof change !== 'object') return;
          makeBookingHistoryChange(details, key, change.old, change.new);
          detailCount += 1;
        });
      } else if (event.event_type === 'create' || event.event_type === 'legacy_create') {
        const snapshot = event.booking_snapshot || {};
        if (snapshot.order_number) { makeBookingHistoryChange(details, 'order_number', null, snapshot.order_number); detailCount += 1; }
        if (snapshot.slot_date) { makeBookingHistoryChange(details, 'slot_date', null, snapshot.slot_date); detailCount += 1; }
        if (snapshot.slot_hour !== null && snapshot.slot_hour !== undefined) { makeBookingHistoryChange(details, 'slot_hour', null, snapshot.slot_hour); detailCount += 1; }
      } else if (event.event_type === 'delete') {
        const snapshot = event.booking_snapshot || {};
        if (snapshot.order_number) { makeBookingHistoryChange(details, 'order_number', snapshot.order_number, '—'); detailCount += 1; }
      }
      if (detailCount) card.appendChild(details);
      if (event.event_source === 'service') {
        const source = document.createElement('div');
        source.className = 'booking-history-event-actor';
        source.textContent = 'Источник: системная операция / интеграция';
        card.appendChild(source);
      }
      bookingHistoryList.appendChild(card);
    });

    if (rows.length >= 100) {
      bookingHistoryNote.hidden = false;
      bookingHistoryNote.textContent = 'Показаны последние 100 событий этой записи.';
    } else {
      bookingHistoryNote.hidden = true;
      bookingHistoryNote.textContent = '';
    }
  };

  const openBookingHistory = async (bookingData) => {
    if (!canViewBookingHistory || !bookingHistoryModal || !bookingData?.id) return;
    const requestId = ++bookingHistoryRequestId;
    bookingHistoryList.innerHTML = '';
    bookingHistoryNote.hidden = true;
    bookingHistoryState.hidden = false;
    bookingHistoryState.textContent = 'Загрузка истории…';
    bookingHistorySubtitle.textContent = `${bookingData.fullCompany || 'Поставщик'} · ${bookingData.doc || 'Без номера документа'}`;
    bookingHistoryModal.style.display = 'flex';
    btnHistoryIcon.disabled = true;

    try {
      // One explicit, narrow read per click. No polling, realtime channel or calendar-wide history fetch.
      const { data, error } = await sb.from('booking_history')
        .select('event_type, actor_name, actor_role, event_source, changed_fields, booking_snapshot, created_at')
        .eq('booking_id', bookingData.id)
        .order('created_at', { ascending: false })
        .limit(100);
      if (requestId !== bookingHistoryRequestId) return;
      if (error) throw error;
      renderBookingHistory(data || [], bookingData);
    } catch (error) {
      if (requestId !== bookingHistoryRequestId) return;
      bookingHistoryState.hidden = false;
      bookingHistoryState.textContent = /booking_history|relation|does not exist|schema cache/i.test(String(error?.message || ''))
        ? 'Журнал истории ещё не подключён. Сначала выполните SQL-патч из папки supabase/migrations.'
        : 'Не удалось загрузить историю. Проверьте соединение и права доступа.';
    } finally {
      if (requestId === bookingHistoryRequestId) btnHistoryIcon.disabled = false;
    }
  };

  btnHistoryIcon?.addEventListener('click', () => {
    if (!canViewBookingHistory || !currentEditBooking) return;
    openBookingHistory(currentEditBooking);
  });

  if(btnEditIcon) {
    btnEditIcon.onclick = () => {
      fieldset.disabled = false;
      btnEditIcon.style.display = 'none';
      btnSaveIcon.style.display = 'flex';
    };
  }

  container.addEventListener('click', (e) => {
    const dotsBtn = e.target.closest('.btn-dots');
    if (dotsBtn) {
      const card = dotsBtn.closest('.slot-box');
      const data = JSON.parse(decodeURIComponent(card.dataset.info));
      currentEditBooking = data;
      editHourWasChanged = false;
      if (mRegistryFile) {
        mRegistryFile.value = '';
        mRegistryFile.disabled = !canEditRegistryForDate(data.slotDate);
      }
      if (mRegistryFileName) {
        mRegistryFileName.textContent = canEditRegistryForDate(data.slotDate) ? 'Выбрать новый реестр' : 'Редактирование реестра закрыто';
        mRegistryFileName.style.color = canEditRegistryForDate(data.slotDate) ? '#475569' : '#94a3b8';
      }
      if (mRegistryEditHint) {
        mRegistryEditHint.textContent = canEditRegistryForDate(data.slotDate)
          ? 'Реестр можно заменить до конца дня приезда.'
          : 'Срок изменения реестра истёк: разрешено только до конца дня приезда.';
      }
      
      fieldset.disabled = true;
      if(!isViewer) {
        btnEditIcon.style.display = 'flex';
        btnSaveIcon.style.display = 'none';
      }
      if (btnHistoryIcon) btnHistoryIcon.style.display = canViewBookingHistory ? 'flex' : 'none';
      
      document.getElementById('mId').value = data.id;
      document.getElementById('mCompany').innerText = data.fullCompany;
      document.getElementById('mDoc').value = data.doc;
      document.getElementById('mOrderType').value = ['order', 'upd', 'etrn'].includes(data.oTypeRaw) ? data.oTypeRaw : 'order';
      document.getElementById('mComment').value = data.comment || '';
      
      isTkEditModal = data.is_tk;
      updateTkDot(tkEditDot, isTkEditModal);
      
      const fileLink = document.getElementById('mFileLink');
      if (data.registry_file_url) {
        fileLink.removeAttribute('href');
        fileLink.style.display = 'inline-flex';
        window.registryStorage.signedUrl(data.registry_file_url).then(url => {
          fileLink.href = url;
          fileLink.target = '_blank';
          fileLink.rel = 'noopener noreferrer';
        }).catch(() => { fileLink.style.display = 'none'; });
      } else {
        fileLink.style.display = 'none';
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

      const updateAvailableHours = () => {
        const mHourSelect = document.getElementById('mHour');
        const currentValue = mHourSelect.value;
        const currentSelected = currentValue !== '' && Number.isFinite(Number(currentValue))
          ? Number(currentValue)
          : Number(data.hour);
        const originalHour = Number(data.hour);
        mHourSelect.innerHTML = '';

        const selectedTypes = Array.from(document.querySelectorAll('#mSupplyTypesGroup input:checked')).map(cb => cb.value);
        const isReserveOnly = isReserveEligibleTypes(selectedTypes);
        let hasSlots = false;

        const maxMain = settings.slots_per_hour || 5;
        const maxRes = settings.reserve_slots_per_hour || 3;

        for (let h = settings.slot_start_hour; h <= settings.slot_end_hour; h++) {
          const hourBookings = (bookings || []).filter(b => b.slot_hour === h);
          let mUsed = 0, rUsed = 0;
          
          hourBookings.forEach(b => {
            if (b.id === data.id) return; 
            const t = b.supply_types?.length ? b.supply_types : [b.supply_type];
            if (isReserveEligibleTypes(t)) {
              if (rUsed < maxRes) rUsed++; else mUsed++;
            } else {
              mUsed++;
            }
          });

          let canMove = false;
          if (isReserveOnly) canMove = (rUsed < maxRes) || (mUsed < maxMain);
          else canMove = (mUsed < maxMain);

          // Всегда оставляем текущий слот доступным в форме редактирования.
          // Если лимит уже превышен, нельзя молча переносить запись в другой час.
          if (canMove || h === originalHour) {
            const currentLabel = h === originalHour && !canMove ? ' (текущий слот)' : '';
            mHourSelect.innerHTML += `<option value="${h}">${h}:00 - ${h+1}:00${currentLabel}</option>`;
            hasSlots = true;
          }
        }

        // На случай, если текущий час находится вне нового диапазона настроек,
        // всё равно показываем его как текущий, не выбирая другой автоматически.
        if (!Array.from(mHourSelect.options).some(opt => Number(opt.value) === originalHour)) {
          const currentOption = document.createElement('option');
          currentOption.value = String(originalHour);
          currentOption.textContent = `${originalHour}:00 - ${originalHour + 1}:00 (текущий слот)`;
          mHourSelect.insertBefore(currentOption, mHourSelect.firstChild);
          hasSlots = true;
        }

        if (!hasSlots) {
          mHourSelect.innerHTML = `<option value="" disabled selected>Нет свободных мест</option>`;
          if (btnSaveIcon) btnSaveIcon.style.display = 'none';
        } else {
          if (!fieldset.disabled && btnSaveIcon) btnSaveIcon.style.display = 'flex';
          if (Array.from(mHourSelect.options).some(opt => Number(opt.value) === currentSelected)) {
            mHourSelect.value = String(currentSelected);
          } else {
            // При изменении типов, если ранее выбранный час перестал подходить,
            // возвращаемся к исходному слоту, а не переносим запись произвольно.
            mHourSelect.value = String(originalHour);
          }
          editHourWasChanged = Number(mHourSelect.value) !== originalHour;
        }
      };

      const mHourSelect = document.getElementById('mHour');
      // Не наследуем час из предыдущей записи, открытой в этом же окне.
      mHourSelect.value = String(Number(data.hour));
      mHourSelect.onchange = () => {
        editHourWasChanged = Number(mHourSelect.value) !== Number(data.hour);
      };

      document.querySelectorAll('#mSupplyTypesGroup input').forEach(cb => {
        cb.onchange = updateAvailableHours;
      });

      updateAvailableHours();
      editModal.style.display = 'flex';
      return;
    }

    const emptySlot = e.target.closest('.sb-empty');
    if (emptySlot && !isViewer) {
      document.getElementById('cHour').value = emptySlot.dataset.hour;
      document.getElementById('createForm').reset();
      selectedSupplier = null; 
      
      if (cFileName) {
        cFileName.textContent = 'Загрузить реестр';
        cFileName.style.color = '';
      }

      isTkCreateModal = false;
      updateTkDot(tkCreateDot, false);

      if(emptySlot.classList.contains('res-empty')) {
         const imCb = document.querySelector('#cSupplyTypesGroup input[value="orders_im"]');
         if(imCb) imCb.checked = true;
      }
      createModal.style.display = 'flex';
    }
  });

  if (!isViewer) {
    if(btnSaveIcon) {
      btnSaveIcon.onclick = async () => {
        if (!confirm('Подтверждаете изменение?')) return;
        
        const selectedTypes = Array.from(document.querySelectorAll('#mSupplyTypesGroup input:checked')).map(cb => cb.value);
        if (selectedTypes.length === 0) return alert('Выберите хотя бы один тип поставки');
        const editComment = document.getElementById('mComment').value.trim();
        if (!requiresVzuComment(selectedTypes, editComment)) return;
        if (!validateBookingTextLengths(
          document.getElementById('mDoc').value,
          editComment
        )) return;
        
        const selectedHour = document.getElementById('mHour').value;
        if (!selectedHour) return alert('Невозможно сохранить: в выбранном часе нет свободных мест для этого типа поставки.');

        const payload = {
          order_number: document.getElementById('mDoc').value.trim(),
          supply_types: selectedTypes,
          is_tk: isTkEditModal,
          comment: editComment
        };
        // Замена реестра/сохранение без изменения часа не трогает slot_hour в БД.
        if (editHourWasChanged && Number(selectedHour) !== Number(currentEditBooking?.hour)) {
          payload.slot_hour = Number(selectedHour);
        }
        // Always send a valid enum member; blank HTML select values must never reach PostgreSQL.
        payload.order_type = resolveOrderTypeForUpdate('mOrderType', currentEditBooking?.oTypeRaw);

        const replacementFile = mRegistryFile?.files?.[0];
        let uploadedRegistryPath = null;
        if (replacementFile) {
          if (!currentEditBooking || !canEditRegistryForDate(currentEditBooking.slotDate)) {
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

        btnSaveIcon.style.opacity = '0.5';
        btnSaveIcon.style.pointerEvents = 'none';

        const { error } = await sb.from('bookings').update(payload).eq('id', document.getElementById('mId').value);
        if (error) {
          if (uploadedRegistryPath) {
            await sb.storage.from('registries').remove([uploadedRegistryPath]);
          }
          alert('Ошибка обновления: ' + error.message);
          btnSaveIcon.style.opacity = '1';
          btnSaveIcon.style.pointerEvents = 'auto';
        } else {
          const { error: syncError } = await sb.functions.invoke('dockslot-puls-sync', {
            body: { action: 'upsert', booking_id: document.getElementById('mId').value }
          });
          if (syncError) console.error('[PULSE sync] Не удалось передать изменения записи:', syncError.message);
          window.location.reload();
        }
      };
    }

    if(btnDeleteIcon) {
      btnDeleteIcon.onclick = async () => {
        if (!confirm('Удалить запись? Данное действие нельзя отменить.')) return;
        const bookingId = document.getElementById('mId').value;
        const { error: syncError } = await sb.functions.invoke('dockslot-puls-sync', {
          body: { action: 'cancel', booking_id: bookingId }
        });
        if (syncError) {
          alert('Не удалось синхронизировать удаление с ПУЛЬС: ' + syncError.message);
          return;
        }
        await sb.from('bookings').delete().eq('id', bookingId);
        window.location.reload();
      };
    }

    if (document.getElementById('createForm')) {
      document.getElementById('createForm').onsubmit = async (e) => {
        e.preventDefault();
        
        if (!selectedSupplier) {
          const searchVal = document.getElementById('cSupplierSearch').value.trim().toLowerCase();
          const matches = allProfiles.filter(p => 
            (p.company_name && p.company_name.toLowerCase().includes(searchVal)) || 
            (p.inn && p.inn.toLowerCase().includes(searchVal))
          );
          if (matches.length === 1) selectedSupplier = matches[0];
          else if (matches.length > 1) return alert('Найдено несколько пользователей. Выберите из списка.');
          else return alert('Поставщик не найден.');
        }

        const selectedTypes = Array.from(document.querySelectorAll('#cSupplyTypesGroup input:checked')).map(cb => cb.value);
        if (selectedTypes.length === 0) return alert('Выберите хотя бы один тип поставки');
        const createComment = document.getElementById('cComment').value.trim();
        if (!requiresVzuComment(selectedTypes, createComment)) return;
        if (!validateBookingTextLengths(
          document.getElementById('cDoc').value,
          createComment
        )) return;

        const btn = document.getElementById('btnCreate');
        btn.innerText = 'Загрузка...'; btn.disabled = true;

        const fileInput = document.getElementById('cRegistryFile');
        const file = fileInput.files[0];
        let fileUrl = null;

        if (file) {
          const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100);
          const filePath = `${selectedSupplier.id}/${Date.now()}_${safeName}`;
          try {
            fileUrl = await window.registryStorage.upload(file, filePath);
          } catch (uploadError) {
            alert(`Ошибка загрузки файла: ${uploadError.message || 'проверьте формат и размер файла'}`);
            btn.innerText = 'Записать поставщика'; btn.disabled = false;
            return;
          }
        }

        const payload = {
          profile_id: selectedSupplier.id,
          slot_date: selectedDate,
          slot_hour: parseInt(document.getElementById('cHour').value),
          supply_types: selectedTypes,
          order_type: resolveOrderTypeForUpdate('cOrderType', 'order'),
          order_number: document.getElementById('cDoc').value.trim(),
          registry_file_url: fileUrl,
          is_tk: isTkCreateModal,
          comment: createComment,
          status: 'active'
        };

        const { error } = await sb.from('bookings').insert([payload]);
        if (error) alert('Ошибка записи: ' + error.message);
        else window.location.reload();
      };
    }
  }
});
