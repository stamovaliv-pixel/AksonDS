document.addEventListener('DOMContentLoaded', async () => {
  const sb = window.supabaseClient;
  if (!sb) return;

  const authProfile = await window.dockslotGetAuthProfile?.();
  const user = authProfile?.user;
  if (!user || authProfile?.error || !authProfile.profile || authProfile.profile.is_blocked) {
    window.location.href = '../index.html';
    return;
  }

  // ОПТИМИЗАЦИЯ: Кэширование глобальных настроек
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
  if (!settings || Object.keys(settings).length === 0) {
    return console.error('Не удалось загрузить настройки');
  }

  // Принудительно показываем цветные полоски даже для неактивных дней
  const styleBlock = document.createElement('style');
  styleBlock.innerHTML = `
    .day-cell.inactive::before { display: block !important; }
    .day-cell.inactive {
      background-color: #f1f5f9 !important;
      opacity: 0.5 !important;
      cursor: not-allowed !important;
      pointer-events: none !important;
    }
    .day-cell.inactive.booked {
      pointer-events: auto !important;
      cursor: pointer !important;
    }
  `;
  document.head.appendChild(styleBlock);

  const calendarGrid = document.getElementById('calendarGrid');
  const upcomingList = document.getElementById('upcomingBookingsList');

  const modal = document.getElementById('bookingDetailsModal');
  const closeBtn = document.getElementById('closeDetailsModalBtn');
  const trashBtn = document.getElementById('deleteBookingBtn');
  const editBtn = document.getElementById('editCalendarBookingBtn');

  if (closeBtn) {
    closeBtn.onclick = () => modal.style.display = 'none';
  }

  window.onclick = (e) => {
    if (e.target === modal) modal.style.display = 'none';
  };

  // Серверная проверка диапазона и все дедлайны используют московское время (Europe/Moscow).
  // Дата на устройстве пользователя может отличаться от московской даты на один день
  // (например, поздним вечером в Европе), что приводило к SQLSTATE 22023.
  const BUSINESS_TIME_ZONE = 'Europe/Moscow';
  const businessDateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const getBusinessDatePart = (type) => businessDateParts.find((part) => part.type === type)?.value;
  const businessYear = Number(getBusinessDatePart('year'));
  const businessMonth = Number(getBusinessDatePart('month'));
  const businessDay = Number(getBusinessDatePart('day'));

  if (![businessYear, businessMonth, businessDay].every(Number.isFinite)) {
    console.error('Не удалось определить текущую московскую дату для календаря.');
    alert('Не удалось определить дату календаря. Обновите страницу.');
    return;
  }

  // Формируем локальный Date из компонентов даты РЦ, чтобы дальнейшая
  // календарная отрисовка и прибавление дней не зависели от часового пояса устройства.
  const today = new Date(businessYear, businessMonth - 1, businessDay);
  today.setHours(0, 0, 0, 0);

  const isoToday = `${businessYear}-${String(businessMonth).padStart(2, '0')}-${String(businessDay).padStart(2, '0')}`;

  // В календарной сетке текущей недели видны максимум шесть прошедших дат.
  // Для них нужны агрегированные фактические количества из get_calendar_booking_counts().
  const countFrom = new Date(today);
  countFrom.setDate(countFrom.getDate() - 6);
  const countFromIso = `${countFrom.getFullYear()}-${String(countFrom.getMonth() + 1).padStart(2, '0')}-${String(countFrom.getDate()).padStart(2, '0')}`;

  const countTo = new Date(today);
  countTo.setDate(countTo.getDate() + 35);
  const countToIso = `${countTo.getFullYear()}-${String(countTo.getMonth() + 1).padStart(2, '0')}-${String(countTo.getDate()).padStart(2, '0')}`;

  const [
    { data: userBookings, error: bookingsError },
    { data: bookingCounts, error: countsError }
  ] = await Promise.all([
    sb.from('bookings')
      .select('id, slot_date, slot_hour, supply_type, supply_types, order_type, order_number, profile_id')
      .eq('profile_id', user.id)
      .eq('status', 'active')
      .gte('slot_date', isoToday)
      .order('slot_date', { ascending: true })
      .order('slot_hour', { ascending: true }),

    (async () => {
      let result = await sb.rpc('get_calendar_booking_counts', {
        p_from: countFromIso,
        p_to: countToIso
      });
      // Если SQL исторических агрегатов ещё не применён, не ломаем будущий календарь:
      // повторяем запрос в исходном разрешённом диапазоне.
      if (result.error && countFromIso < isoToday) {
        console.warn('[DockSlot calendar] Исторические агрегаты недоступны; повторяем запрос только на будущий диапазон:', result.error.message || result.error);
        result = await sb.rpc('get_calendar_booking_counts', {
          p_from: isoToday,
          p_to: countToIso
        });
      }
      return result;
    })()
  ]);

  if (bookingsError || countsError) {
    console.error('Ошибка загрузки календаря:', bookingsError || countsError);
    alert('Не удалось загрузить доступность календаря. Обновите страницу.');
    return;
  }

  let advisorySnapshot = null;
  if (window.dockslotLoadAdvisory?.loadSnapshot) {
    advisorySnapshot = await window.dockslotLoadAdvisory.loadSnapshot(sb, isoToday, countToIso);
  }
  const advisoryDaysByDate = new Map((advisorySnapshot?.days || []).map(item => [String(item.slot_date), item]));

  const bookedDates = new Set();
  userBookings.forEach(b => bookedDates.add(b.slot_date));

  const dateCapacities = {};
  (bookingCounts || []).forEach(row => {
    dateCapacities[row.slot_date] = Number(row.booking_count || 0);
  });

  const supplyTypes = {};

  if (settings.supply_types) {
    settings.supply_types.forEach(st => {
      supplyTypes[String(st.id)] = String(st.name || st.id);

      if (st.name) {
        supplyTypes[String(st.name)] = String(st.name);
      }
    });
  }

  const orderTypes = {
    'order': 'Заказ',
    'upd': 'УПД',
    'etrn': 'ЭТрН'
  };

  const PULS_RETURN_BE_ICON = `<svg class="puls-return-be-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.1 4.8a7.3 7.3 0 0 1 9.1 1.1l1.3 1.7"/><path d="m18.1 3.8.5 3.9-3.9-.5"/><path d="M19.1 11.6a7.3 7.3 0 0 1-4.6 7.2l-2 .7"/><path d="m15.3 21-3.1-2.5 3.6-1.6"/><path d="M8.8 19.4a7.3 7.3 0 0 1-4.4-7.3l.4-2.1"/><path d="m2.8 12.8 2-3.4 2.1 3.4"/></svg>`;

  const getSupplyIcon = (id, name) => {
    const key = String(id ?? '').toLowerCase();
    const n = String(name ?? '').toLowerCase();

    if (key === 'orders_im' || n.includes('им')) return '📦';
    if (key === 'puls_return_be' || n.includes('возврат с бе')) return PULS_RETURN_BE_ICON;
    if (key === 'return' || n.includes('возврат')) return '↩️';
    if (key === 'mix' || n.includes('микс')) return '🔀';
    if (n.includes('сток')) return '🏭';
    if (n.includes('кросс')) return '🚚';

    return '🏷️';
  };

  const getBookingSupplyValues = (booking) => {
    let values = Array.isArray(booking.supply_types)
      ? booking.supply_types
      : [];

    if (!values.length && Array.isArray(booking.supply_type)) {
      values = booking.supply_type;
    }

    if (
      !values.length &&
      booking.supply_type !== null &&
      booking.supply_type !== undefined &&
      String(booking.supply_type).trim()
    ) {
      values = [booking.supply_type];
    }

    return values.map(value => {
      if (value && typeof value === 'object') {
        return value.id ?? value.name ?? '';
      }

      return value;
    }).map(value => String(value ?? '').trim()).filter(Boolean);
  };

  const renderSupplyTypeDetails = (container, booking) => {
    if (!container) return;

    container.replaceChildren();

    const values = getBookingSupplyValues(booking);

    if (!values.length) {
      container.textContent = 'Не указан';
      return;
    }

    values.forEach((value, index) => {
      const name = String(value) === 'puls_return_be' ? 'Возврат с БЕ' : (supplyTypes[value] || value);

      if (index > 0) {
        container.appendChild(document.createTextNode('  '));
      }

      const icon = document.createElement('span');
      icon.className = 'supply-type-icon';
      icon.innerHTML = getSupplyIcon(value, name);
      icon.title = String(value) === 'puls_return_be' ? 'Возврат с БЕ' : `Тип поставки: ${name}`;
      icon.setAttribute('aria-label', String(value) === 'puls_return_be' ? 'Возврат с БЕ' : `Тип поставки: ${name}`);
      icon.setAttribute('role', 'img');

      container.appendChild(icon);
    });
  };

  if (upcomingList) {
    upcomingList.innerHTML = '';

    if (userBookings.length === 0) {
      upcomingList.innerHTML = `
        <div style="grid-column: 1 / -1; color: var(--color-text-muted); font-size: 14px;">
          У вас пока нет активных слотов.
        </div>
      `;
    } else {
      const nextSeven = userBookings.slice(0, 7);

      nextSeven.forEach(booking => {
        const [bookingYear, bookingMonth, bookingDay] = String(booking.slot_date).split('-');
        const dateStr = `${bookingDay}.${bookingMonth}.${bookingYear}`;

        const timeStr = `${booking.slot_hour}:00 - ${booking.slot_hour + 1}:00`;

        const orderName =
          orderTypes[booking.order_type] ||
          booking.order_type ||
          'Документ';

        const orderNum = booking.order_number;

        const item = document.createElement('div');
        item.className = 'booking-item';
        item.title = 'Нажмите для просмотра деталей';

        item.innerHTML = `
          <div class="booking-date">${dateStr}</div>
          <div class="booking-time">${timeStr}</div>
        `;

        item.addEventListener('click', () => {
          document.getElementById('modalDate').innerText = dateStr;
          document.getElementById('modalTime').innerText = timeStr;

          renderSupplyTypeDetails(
            document.getElementById('modalType'),
            booking
          );

          document.getElementById('modalDoc').innerText =
            `${orderName} №${orderNum}`;

          trashBtn.onclick = async () => {
            if (confirm(
              `Вы уверены, что хотите отменить запись на ${dateStr} (${timeStr})?`
            )) {
              const { error: delError } = await sb
                .from('bookings')
                .delete()
                .eq('id', booking.id);

              if (delError) {
                alert('Ошибка при отмене: ' + delError.message);
              } else {
                window.location.reload();
              }
            }
          };

          if (editBtn) {
            const todayLocal = new Intl.DateTimeFormat('en-CA', {
              timeZone: 'Europe/Moscow',
              year: 'numeric',
              month: '2-digit',
              day: '2-digit'
            }).format(new Date());

            const editable =
              String(booking.slot_date || '') >= todayLocal;

            editBtn.style.display = editable ? 'inline-flex' : 'none';

            editBtn.onclick = () => {
              window.location.href =
                `day.html?date=${encodeURIComponent(booking.slot_date)}&editBooking=${encodeURIComponent(booking.id)}`;
            };
          }

          modal.style.display = 'flex';
        });

        upcomingList.appendChild(item);
      });
    }
  }

  if (calendarGrid) {
    calendarGrid.innerHTML = '';

    const diffToMonday =
      today.getDay() === 0 ? 6 : today.getDay() - 1;

    const startDate = new Date(today);
    startDate.setDate(today.getDate() - diffToMonday);

    const endActiveDate = new Date(today);
    endActiveDate.setDate(today.getDate() + 29);

    const currentRealHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: BUSINESS_TIME_ZONE, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));

    const startHour = settings.slot_start_hour ?? 9;
    const endHour = settings.slot_end_hour ?? 17;
    const slotsPerHour = settings.slots_per_hour ?? 5;

    // ИСПРАВЛЕНИЕ:
    // Дневная вместимость учитывает основные и резервные места.
    // Основные места доступны всем типам поставок.
    // Резервные места остаются доступны только для «Заказы ИМ».
    const reserveSlotsPerHour = Number(
      settings.reserve_slots_per_hour ?? 0
    );

    const maxCapacityPerDay =
      (Number(endHour) - Number(startHour) + 1) *
      (Number(slotsPerHour) + reserveSlotsPerHour);

    for (let i = 0; i < 35; i++) {
      const d = new Date(startDate);

      d.setDate(startDate.getDate() + i);
      d.setHours(0, 0, 0, 0);

      const isoDate =
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

      const dayCell = document.createElement('div');
      dayCell.dataset.date = isoDate;

      let isActive = d >= today && d <= endActiveDate;

      const excludedDates = Array.isArray(settings.booking_excluded_dates)
        ? settings.booking_excluded_dates
        : [];

      const isExcludedDate = excludedDates.includes(isoDate);

      if (isExcludedDate) {
        isActive = false;
      }

      const jsDay = d.getDay();
      const dbDay = jsDay === 0 ? 7 : jsDay;

      if (
        settings.available_days &&
        !settings.available_days.includes(dbDay)
      ) {
        isActive = false;
      }

      // Дата заполнена только при исчерпании общей вместимости:
      // основные + резервные места.
      let isFull =
        (dateCapacities[isoDate] || 0) >= maxCapacityPerDay;

      if (isoDate === isoToday && currentRealHour >= endHour) {
        isFull = true;
      }

      let isClickable = false;

      if (!isActive) {
        dayCell.className = 'day-cell inactive';
      } else if (bookedDates.has(isoDate)) {
        dayCell.className = 'day-cell booked';
        isClickable = true;
      } else if (isFull) {
        dayCell.className = 'day-cell inactive';
      } else {
        dayCell.className = 'day-cell';
        isClickable = true;
      }

      if ((jsDay === 0 || jsDay === 6) && isActive && !isFull) {
        dayCell.style.backgroundColor = '#f8fafc';
      }

      dayCell.innerHTML = `
        <div class="date-text">
          ${d.toLocaleDateString('ru-RU', {
            day: '2-digit',
            month: '2-digit'
          })}
        </div>
      `;

      if (isExcludedDate) {
        dayCell.title = 'Запись на эту дату закрыта администратором';

        dayCell.setAttribute(
          'aria-label',
          `${d.toLocaleDateString('ru-RU')}: запись закрыта администратором`
        );

        dayCell.classList.add('date-excluded');
      }

      const advisorySettings = advisorySnapshot?.settings || {};
      const historicalItem = isoDate < isoToday
        ? window.dockslotLoadAdvisory?.createHistoricalItem?.(
            dateCapacities[isoDate] || 0, maxCapacityPerDay, advisorySettings
          )
        : null;
      window.dockslotLoadAdvisory?.applyCalendarCell(
        dayCell, advisoryDaysByDate.get(isoDate) || historicalItem, advisorySettings
      );

      if (isClickable || bookedDates.has(isoDate)) {
        dayCell.addEventListener('click', () => {
          window.location.href = `day.html?date=${isoDate}`;
        });
      }

      calendarGrid.appendChild(dayCell);
    }
    window.dockslotLoadAdvisory?.renderCalendarPanel(calendarGrid, advisorySnapshot);

    if (advisorySnapshot?.settings) {
      window.dockslotLoadAdvisory?.watch(sb, async () => {
        const fresh = await window.dockslotLoadAdvisory.loadSnapshot(sb, isoToday, countToIso);
        const freshDays = new Map((fresh?.days || []).map(item => [String(item.slot_date), item]));
        calendarGrid.querySelectorAll('.day-cell[data-date]').forEach((cell) => {
          const cellDate = cell.dataset.date;
          const freshSettings = fresh?.settings || {};
          const historicalItem = cellDate < isoToday
            ? window.dockslotLoadAdvisory.createHistoricalItem?.(
                dateCapacities[cellDate] || 0, maxCapacityPerDay, freshSettings
              )
            : null;
          window.dockslotLoadAdvisory.applyCalendarCell(
            cell, freshDays.get(cellDate) || historicalItem, freshSettings
          );
        });
        window.dockslotLoadAdvisory.renderCalendarPanel(calendarGrid, fresh);
      }, advisorySnapshot.settings);
    }
  }

  const logoutBtn = document.getElementById('logoutBtn');

  if (logoutBtn) {
    logoutBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      await sb.auth.signOut();
      window.location.href = '../index.html';
    });
  }
});
