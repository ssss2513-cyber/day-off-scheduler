// ===== State =====
let currentUser = null;
let currentWeek = null;
let allDayOffs = [];
let myDayOffs = [];
let members = [];
let consecutiveAlerts = [];
let myVacationRequests = [];
let allVacationRequests = [];
let adminVacFilter = 'all';
let rejectTargetRequest = null;
let notifications = [];
let unreadNotifCount = 0;
let knownLatestNotifId = null;
let notifPollTimer = null;
let swRegistration = null;
let viewDate = new Date(); // Current viewing week reference date

const DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ===== API Helper =====
async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...options,
  });
  if (res.status === 401 && !url.includes('/login') && !url.includes('/register') && !url.includes('/me')) {
    currentUser = null;
    document.getElementById('main-page').style.display = 'none';
    document.getElementById('auth-page').style.display = 'flex';
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || '요청 실패');
  }
  return data;
}

// ===== Toast =====
function showToast(msg, type = '') {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.className = 'toast ' + type;
  toast.style.display = 'block';
  setTimeout(() => { toast.style.display = 'none'; }, 2500);
}

// ===== Auth =====
document.querySelectorAll('.auth-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.auth-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    const isLogin = tab.dataset.tab === 'login';
    document.getElementById('login-form').style.display = isLogin ? 'block' : 'none';
    document.getElementById('register-form').style.display = isLogin ? 'none' : 'block';
    document.getElementById('auth-error').style.display = 'none';
  });
});

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('auth-error');
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username: document.getElementById('login-username').value,
        password: document.getElementById('login-password').value,
      }),
    });
    currentUser = data.user;
    showMainPage();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

document.getElementById('register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('auth-error');
  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('reg-name').value,
        username: document.getElementById('reg-username').value,
        password: document.getElementById('reg-password').value,
      }),
    });
    currentUser = data.user;
    showToast(data.message, 'success');
    showMainPage();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
  }
});

document.getElementById('btn-logout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' });
  currentUser = null;
  if (notifPollTimer) {
    clearInterval(notifPollTimer);
    notifPollTimer = null;
  }
  knownLatestNotifId = null;
  document.getElementById('main-page').style.display = 'none';
  document.getElementById('auth-page').style.display = 'flex';
});

// ===== Initialize =====
async function init() {
  try {
    const data = await api('/api/auth/me');
    currentUser = data.user;
    showMainPage();
  } catch {
    document.getElementById('auth-page').style.display = 'flex';
  }
}

async function showMainPage() {
  document.getElementById('auth-page').style.display = 'none';
  document.getElementById('main-page').style.display = 'block';

  const badge = currentUser.role === 'admin' ? '👑 관리자 ' : '';
  document.getElementById('user-info').textContent = `${badge}${currentUser.name}`;

  // 관리자 전용 메뉴 및 요약표 제어 (일반 팀원은 본인 일정만 확인)
  const isAdmin = currentUser.role === 'admin';
  document.getElementById('admin-controls').style.display = isAdmin ? 'flex' : 'none';
  document.getElementById('admin-summary-section').style.display = isAdmin ? 'block' : 'none';
  const adminVacCard = document.getElementById('admin-vacation-card');
  if (adminVacCard) adminVacCard.style.display = isAdmin ? 'block' : 'none';

  switchMainView('calendar', { reload: false });
  initVacationFormDates();

  if (isAdmin) {
    await loadMembers();
  }

  // URL에 weekStart 파라미터가 있으면 해당 주차로 이동 (푸시 알림 클릭 시)
  const params = new URLSearchParams(window.location.search);
  const weekStartParam = params.get('weekStart');
  if (weekStartParam && /^\d{4}-\d{2}-\d{2}$/.test(weekStartParam)) {
    viewDate = parseDate(weekStartParam);
    await loadWeekData();
  } else {
    // 첫 페이지 진입 시: 마감된 주차가 아닌 '진행 중'인 최신 주차를 실시간으로 먼저 로드
    await loadInitialActiveWeek();
  }

  await loadVacationData();
  await initPushSupport();
  await loadNotifications({ isPoll: false });

  if (notifPollTimer) clearInterval(notifPollTimer);
  notifPollTimer = setInterval(() => {
    if (currentUser) {
      loadNotifications({ isPoll: true });
    }
  }, 25000);
}

// ===== Members =====
async function loadMembers() {
  try {
    const data = await api('/api/auth/members');
    members = data.members;
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ===== Week Navigation (일요일 ~ 토요일) =====
function getSunday(d) {
  const date = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = date.getDay(); // 0=일, 1=월, ..., 6=토
  date.setDate(date.getDate() - day);
  date.setHours(0, 0, 0, 0);
  return date;
}

function formatDate(d) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function getWeekDates(refDate) {
  const sunday = getSunday(refDate);
  const dates = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(sunday.getFullYear(), sunday.getMonth(), sunday.getDate() + i);
    dates.push(d);
  }
  return dates;
}

document.getElementById('btn-prev-week').addEventListener('click', () => {
  viewDate.setDate(viewDate.getDate() - 7);
  loadWeekData();
});

document.getElementById('btn-next-week').addEventListener('click', () => {
  viewDate.setDate(viewDate.getDate() + 7);
  loadWeekData();
});

document.getElementById('btn-active-week')?.addEventListener('click', () => {
  loadInitialActiveWeek();
});

// 첫 페이지 접속 시 마감되지 않고 진행 중인 가장 빠른 주차 자동 로드
async function loadInitialActiveWeek() {
  try {
    const data = await api('/api/schedule/active');
    currentWeek = data.week;
    allDayOffs = data.dayOffs || [];
    myDayOffs = data.myDayOffs || [];

    if (currentWeek?.start_date) {
      viewDate = parseDate(currentWeek.start_date);
    }

    updateWeekUI();
    renderCalendar();
    renderSummary();
    if (currentUser?.role === 'admin') {
      await loadConsecutiveAlerts();
    }
  } catch (err) {
    await loadWeekData();
  }
}

async function loadWeekData() {
  const sunday = getSunday(viewDate);
  const startDate = formatDate(sunday);

  try {
    const data = await api(`/api/schedule/range?startDate=${startDate}`);
    currentWeek = data.week;
    allDayOffs = data.dayOffs;
    myDayOffs = data.myDayOffs;

    updateWeekUI();
    renderCalendar();
    renderSummary();
    if (currentUser?.role === 'admin') {
      await loadConsecutiveAlerts();
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function updateWeekUI() {
  const w = currentWeek;
  const titleEl = document.getElementById('week-title');
  if (titleEl) {
    titleEl.textContent = `${w.year}년 ${w.week_number}주차`;
  }

  const datesEl = document.getElementById('week-dates');
  if (datesEl) {
    datesEl.textContent = `${w.year}년 ${w.week_number}주차 (${w.start_date} ~ ${w.end_date})`;
  }

  const statusEl = document.getElementById('week-status');
  if (statusEl) {
    if (w.is_closed) {
      statusEl.textContent = '🔒 마감됨';
      statusEl.className = 'badge badge-closed';
    } else {
      statusEl.textContent = '📝 진행 중';
      statusEl.className = 'badge badge-open';
    }
  }

  // Update admin toggle button
  const toggleBtn = document.getElementById('btn-toggle-week');
  if (toggleBtn) {
    if (w.is_closed) {
      toggleBtn.innerHTML = '<i class="ri-lock-unlock-line"></i> 마감 해제';
      toggleBtn.className = 'btn btn-sm btn-success';
    } else {
      toggleBtn.innerHTML = '<i class="ri-lock-line"></i> 이번 주 마감';
      toggleBtn.className = 'btn btn-sm btn-danger';
    }
  }
}

// ===== Calendar Rendering =====
function renderCalendar() {
  const grid = document.getElementById('calendar-grid');
  const weekDates = getWeekDates(viewDate);
  const isClosed = currentWeek.is_closed;

  const countBadge = document.getElementById('my-count-badge');
  if (countBadge) {
    countBadge.textContent = `내 선택: ${myDayOffs.length}일`;
  }

  grid.innerHTML = '';

  weekDates.forEach((date) => {
    const dateStr = formatDate(date);
    const dayIdx = date.getDay(); // 0=일, ..., 6=토
    const isSunday = dayIdx === 0;
    const isSaturday = dayIdx === 6;

    // Find my dayoff for this date
    const myDayOff = myDayOffs.find(d => d.date === dateStr);
    // Count all dayoffs for this date
    const dateDayOffs = allDayOffs.filter(d => d.date === dateStr);

    const card = document.createElement('div');
    card.className = 'day-card';
    if (isSunday) card.classList.add('sunday');
    if (isSaturday) card.classList.add('saturday');
    if (isClosed) card.classList.add('disabled');
    if (myDayOff) {
      card.classList.add(myDayOff.is_fixed ? 'fixed' : 'selected');
    }

    let statusHTML = '';
    let actionsHTML = '';

    if (myDayOff) {
      if (myDayOff.is_fixed) {
        statusHTML = `<span class="day-status fix" title="${myDayOff.reason || ''}">🔒 픽스 (${myDayOff.reason ? myDayOff.reason.substring(0, 5) : '사유'})</span>`;
      } else {
        statusHTML = `<span class="day-status off">✓ 휴무 선택됨</span>`;
      }
      if (!isClosed) {
        actionsHTML = `
          <div class="day-actions">
            <button type="button" class="fix-btn" data-date="${dateStr}" title="픽스 사유 작성/수정">📌 픽스</button>
            <button type="button" class="cancel-btn" data-date="${dateStr}" title="선택 취소">✕ 취소</button>
          </div>
        `;
      }
    } else {
      statusHTML = `<span class="day-status placeholder">클릭하여 선택</span>`;
      if (!isClosed) {
        actionsHTML = `
          <div class="day-actions">
            <button type="button" class="fix-btn" data-date="${dateStr}" title="픽스(필수)로 등록">📌 픽스</button>
          </div>
        `;
      }
    }

    const countHTML = (currentUser.role === 'admin' && dateDayOffs.length > 0)
      ? `<span class="day-count">${dateDayOffs.length}명</span>` : '';

    card.innerHTML = `
      ${countHTML}
      <span class="day-name">${DAY_NAMES[dayIdx]}요일</span>
      <span class="day-number">${date.getDate()}</span>
      <span class="day-month">${date.getMonth() + 1}월</span>
      ${statusHTML}
      ${actionsHTML}
    `;

    // Click handler: 카드 클릭 시 즉시 토글 (복수 날짜도 톡톡 누르면 바로바로 다중 선택)
    if (!isClosed) {
      card.addEventListener('click', (e) => {
        const fixBtn = e.target.closest('.fix-btn');
        const cancelBtn = e.target.closest('.cancel-btn');

        if (fixBtn) {
          e.stopPropagation();
          openFixModal(fixBtn.dataset.date);
          return;
        }

        if (cancelBtn) {
          e.stopPropagation();
          removeDayOff(cancelBtn.dataset.date);
          return;
        }

        // 카드 본체 클릭 시: 이미 선택되어 있으면 취소, 없으면 바로 휴무 선택 (토글)
        if (myDayOff) {
          removeDayOff(dateStr);
        } else {
          addDayOff(dateStr);
        }
      });
    }

    grid.appendChild(card);
  });
}

// ===== Day Off Actions =====
async function addDayOff(date) {
  try {
    await api('/api/schedule/dayoff', {
      method: 'POST',
      body: JSON.stringify({ date, is_fixed: false }),
    });
    showToast('휴무가 등록되었습니다.', 'success');
    await loadWeekData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function removeDayOff(date) {
  try {
    await api(`/api/schedule/dayoff/${date}`, { method: 'DELETE' });
    showToast('휴무가 취소되었습니다.', 'success');
    await loadWeekData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ===== Fix Modal =====
let fixTargetDate = null;

function openFixModal(date) {
  fixTargetDate = date;
  const d = parseDate(date);
  document.getElementById('fix-date-label').textContent =
    `📅 ${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${DAY_NAMES[d.getDay()]}요일)`;
  document.getElementById('fix-reason').value = '';
  document.getElementById('fix-modal').style.display = 'flex';
}

document.getElementById('modal-close').addEventListener('click', () => {
  document.getElementById('fix-modal').style.display = 'none';
});

document.getElementById('btn-fix-cancel').addEventListener('click', () => {
  document.getElementById('fix-modal').style.display = 'none';
});

document.getElementById('btn-fix-confirm').addEventListener('click', async () => {
  const reason = document.getElementById('fix-reason').value.trim();
  if (!reason) {
    showToast('픽스 사유를 입력해주세요.', 'error');
    return;
  }

  try {
    await api('/api/schedule/dayoff', {
      method: 'POST',
      body: JSON.stringify({
        date: fixTargetDate,
        is_fixed: true,
        reason,
      }),
    });
    document.getElementById('fix-modal').style.display = 'none';
    showToast('픽스 휴무가 설정되었습니다.', 'success');
    await loadWeekData();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Close modals on backdrop click
document.getElementById('fix-modal').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById('fix-modal').style.display = 'none';
  }
});

document.getElementById('members-modal').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById('members-modal').style.display = 'none';
  }
});

// ===== Summary Table (관리자 전용 & 휴무 직접 수정 가능) =====
function renderSummary() {
  if (currentUser?.role !== 'admin') return;

  const weekDates = getWeekDates(viewDate);
  const headerRow = document.getElementById('summary-header');
  const tbody = document.getElementById('summary-body');
  if (!headerRow || !tbody) return;

  // Header (일요일 ~ 토요일)
  headerRow.innerHTML = '<th>이름</th>';
  weekDates.forEach((date) => {
    const dayIdx = date.getDay();
    const isSunday = dayIdx === 0;
    const isSaturday = dayIdx === 6;
    const cls = isSunday ? 'sunday-header' : (isSaturday ? 'saturday-header' : '');
    headerRow.innerHTML += `<th class="${cls}">${date.getMonth() + 1}/${date.getDate()}<br><small>${DAY_NAMES[dayIdx]}</small></th>`;
  });

  // Body
  tbody.innerHTML = '';
  members.forEach(member => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="name-cell">${member.name} <small class="cell-username">(${member.username})</small></td>`;

    weekDates.forEach(date => {
      const dateStr = formatDate(date);
      const dayOff = allDayOffs.find(d => Number(d.user_id) === Number(member.id) && d.date === dateStr);

      let cellContent = '-';
      let cellClass = 'summary-cell-editable';

      if (dayOff) {
        if (dayOff.is_fixed) {
          cellContent = `<span class="cell-fix" title="${dayOff.reason || ''}">🔒 ${dayOff.reason ? dayOff.reason.substring(0, 6) : '픽스'}</span>`;
        } else {
          cellContent = `<span class="cell-off">휴무</span>`;
        }
      }

      const td = document.createElement('td');
      td.className = cellClass;
      td.dataset.userId = member.id;
      td.dataset.userName = member.name;
      td.dataset.date = dateStr;
      td.title = `클릭하여 ${member.name} 님의 휴무 수정`;
      td.innerHTML = cellContent;

      td.addEventListener('click', () => {
        openAdminDayOffModal(member.id, member.name, dateStr);
      });

      tr.appendChild(td);
    });

    tbody.appendChild(tr);
  });
}

// ===== Admin Day-off Edit Modal =====
let adminTargetUser = null;
let adminTargetDate = null;

function openAdminDayOffModal(userId, userName, dateStr) {
  adminTargetUser = { id: userId, name: userName };
  adminTargetDate = dateStr;

  const d = parseDate(dateStr);
  document.getElementById('admin-dayoff-info').textContent = `👤 ${userName} 님의 휴무 상태 변경`;
  document.getElementById('admin-dayoff-date').textContent =
    `📅 ${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${DAY_NAMES[d.getDay()]}요일)`;

  const existing = allDayOffs.find(d => Number(d.user_id) === Number(userId) && d.date === dateStr);
  const reasonGroup = document.getElementById('admin-fixed-reason-group');
  const reasonInput = document.getElementById('admin-fixed-reason');

  if (existing) {
    if (existing.is_fixed) {
      document.querySelector('input[name="admin-dayoff-type"][value="fixed"]').checked = true;
      reasonGroup.style.display = 'block';
      reasonInput.value = existing.reason || '';
    } else {
      document.querySelector('input[name="admin-dayoff-type"][value="off"]').checked = true;
      reasonGroup.style.display = 'none';
      reasonInput.value = '';
    }
  } else {
    document.querySelector('input[name="admin-dayoff-type"][value="work"]').checked = true;
    reasonGroup.style.display = 'none';
    reasonInput.value = '';
  }

  document.getElementById('admin-dayoff-modal').style.display = 'flex';
}

document.querySelectorAll('input[name="admin-dayoff-type"]').forEach(radio => {
  radio.addEventListener('change', (e) => {
    const isFixed = e.target.value === 'fixed';
    const reasonGroup = document.getElementById('admin-fixed-reason-group');
    if (reasonGroup) {
      reasonGroup.style.display = isFixed ? 'block' : 'none';
    }
  });
});

document.getElementById('btn-admin-dayoff-save')?.addEventListener('click', async () => {
  if (!adminTargetUser || !adminTargetDate) return;

  const selectedType = document.querySelector('input[name="admin-dayoff-type"]:checked')?.value;
  const reason = document.getElementById('admin-fixed-reason').value.trim();

  try {
    if (selectedType === 'work') {
      await api(`/api/admin/dayoff/${adminTargetUser.id}/${adminTargetDate}`, {
        method: 'DELETE',
      });
      showToast(`${adminTargetUser.name} 님의 휴무가 취소(근무)되었습니다.`, 'success');
    } else if (selectedType === 'off') {
      await api('/api/admin/dayoff', {
        method: 'POST',
        body: JSON.stringify({
          userId: adminTargetUser.id,
          date: adminTargetDate,
          is_fixed: false,
        }),
      });
      showToast(`${adminTargetUser.name} 님의 일반 휴무가 저장되었습니다.`, 'success');
    } else if (selectedType === 'fixed') {
      if (!reason) {
        showToast('픽스 사유를 입력해주세요.', 'error');
        return;
      }
      await api('/api/admin/dayoff', {
        method: 'POST',
        body: JSON.stringify({
          userId: adminTargetUser.id,
          date: adminTargetDate,
          is_fixed: true,
          reason,
        }),
      });
      showToast(`${adminTargetUser.name} 님의 픽스 휴무가 설정되었습니다.`, 'success');
    }

    document.getElementById('admin-dayoff-modal').style.display = 'none';
    await loadWeekData();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('admin-dayoff-modal-close')?.addEventListener('click', () => {
  document.getElementById('admin-dayoff-modal').style.display = 'none';
});

document.getElementById('btn-admin-dayoff-cancel')?.addEventListener('click', () => {
  document.getElementById('admin-dayoff-modal').style.display = 'none';
});

document.getElementById('admin-dayoff-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById('admin-dayoff-modal').style.display = 'none';
  }
});

// ===== Admin: Toggle Week =====
document.getElementById('btn-toggle-week').addEventListener('click', async () => {
  if (!currentWeek) return;

  const action = currentWeek.is_closed ? 'open' : 'close';
  const confirmMsg = currentWeek.is_closed
    ? '마감을 해제하시겠습니까? 팀원들이 다시 수정할 수 있습니다.'
    : '이 주차를 마감하시겠습니까? 팀원들은 더 이상 수정할 수 없습니다.';

  if (!confirm(confirmMsg)) return;

  try {
    const url = `/api/admin/${action}-week/${currentWeek.id}`;
    const data = await api(url, { method: 'POST' });
    showToast(data.message, 'success');
    await loadWeekData();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ===== Admin: Export =====
function exportExcel() {
  if (!currentWeek) return;
  window.location.href = `/api/admin/export/${currentWeek.id}`;
}

document.getElementById('btn-export')?.addEventListener('click', exportExcel);

// ===== Admin: Members Management (검색, 역할 변경 & 멤버 해제) =====
function renderMembersList(filterText = '') {
  const list = document.getElementById('members-list');
  const countBadge = document.getElementById('members-count-badge');
  if (!list) return;

  list.innerHTML = '';
  const q = filterText.toLowerCase().trim();
  const filtered = members.filter(m => 
    !q || m.name.toLowerCase().includes(q) || m.username.toLowerCase().includes(q)
  );

  if (countBadge) {
    countBadge.textContent = q ? `검색: ${filtered.length}명 / 총 ${members.length}명` : `총 ${members.length}명`;
  }

  filtered.forEach(member => {
    const tr = document.createElement('tr');
    const roleClass = member.role === 'admin' ? 'role-admin' : 'role-member';
    const roleText = member.role === 'admin' ? '관리자' : '멤버';
    const createdAt = new Date(member.created_at).toLocaleDateString('ko-KR');

    tr.innerHTML = `
      <td><strong>${member.name}</strong></td>
      <td>${member.username}</td>
      <td><span class="role-badge ${roleClass}">${roleText}</span></td>
      <td>${createdAt}</td>
      <td>
        ${Number(member.id) !== Number(currentUser.id) ? `
          <div style="display:inline-flex;align-items:center;gap:6px;">
            <select class="role-select" data-user-id="${member.id}" style="padding:4px 8px;border-radius:4px;border:1px solid #ddd;font-size:12px;font-family:inherit;">
              <option value="member" ${member.role === 'member' ? 'selected' : ''}>멤버</option>
              <option value="admin" ${member.role === 'admin' ? 'selected' : ''}>관리자</option>
            </select>
            <button type="button" class="btn-remove-member" data-user-id="${member.id}" data-user-name="${member.name}" title="팀원에서 해제">
              <i class="ri-user-unfollow-line"></i> 해제
            </button>
          </div>
        ` : '<span style="color:#999;font-size:12px;">본인</span>'}
      </td>
    `;

    const select = tr.querySelector('.role-select');
    if (select) {
      select.addEventListener('change', async (e) => {
        try {
          await api(`/api/admin/change-role/${member.id}`, {
            method: 'POST',
            body: JSON.stringify({ role: e.target.value }),
          });
          showToast('역할이 변경되었습니다.', 'success');
          await loadMembers();
          renderMembersList(document.getElementById('member-search-input')?.value || '');
        } catch (err) {
          showToast(err.message, 'error');
          e.target.value = member.role;
        }
      });
    }

    const removeBtn = tr.querySelector('.btn-remove-member');
    if (removeBtn) {
      removeBtn.addEventListener('click', async () => {
        const confirmMsg = `정말 "${member.name} (${member.username})" 님을 멤버에서 해제(삭제)하시겠습니까?\n등록된 모든 휴무 일정 데이터도 함께 삭제됩니다.`;
        if (!confirm(confirmMsg)) return;

        try {
          const res = await api(`/api/admin/members/${member.id}`, { method: 'DELETE' });
          showToast(res.message, 'success');
          await loadMembers();
          await loadWeekData();
          renderMembersList(document.getElementById('member-search-input')?.value || '');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    }

    list.appendChild(tr);
  });
}

document.getElementById('btn-members').addEventListener('click', async () => {
  await loadMembers();
  const searchInput = document.getElementById('member-search-input');
  if (searchInput) searchInput.value = '';
  renderMembersList();
  document.getElementById('members-modal').style.display = 'flex';
});

document.getElementById('member-search-input')?.addEventListener('input', (e) => {
  renderMembersList(e.target.value);
});

document.getElementById('members-modal-close').addEventListener('click', () => {
  document.getElementById('members-modal').style.display = 'none';
});

// ===== Admin: Consecutive Day-Off Alerts (3일 이상 연속 휴무 감지 & 확인) =====
async function loadConsecutiveAlerts() {
  if (currentUser?.role !== 'admin') return;

  try {
    const data = await api('/api/admin/consecutive-alerts');
    consecutiveAlerts = data.alerts || [];

    // 1. 관리자 메뉴 상단 뱃지 카운트 업데이트
    const pill = document.getElementById('consecutive-count-pill');
    if (pill) {
      pill.textContent = consecutiveAlerts.length;
      pill.style.display = consecutiveAlerts.length > 0 ? 'inline-block' : 'none';
    }

    // 2. 현황표 상단 배너 알림 업데이트
    const banner = document.getElementById('consecutive-alert-banner');
    const bannerCount = document.getElementById('consecutive-banner-count');
    const bannerList = document.getElementById('consecutive-banner-list');

    if (banner && bannerList) {
      if (consecutiveAlerts.length > 0) {
        banner.style.display = 'block';
        if (bannerCount) bannerCount.textContent = consecutiveAlerts.length;
        bannerList.innerHTML = '';

        consecutiveAlerts.forEach(alert => {
          const chip = document.createElement('div');
          chip.className = 'consecutive-mini-chip';
          const reasonStr = alert.reasons.length > 0 ? ` [${alert.reasons.join(', ')}]` : '';
          chip.innerHTML = `
            <span class="chip-name">👤 ${alert.userName}</span>
            <span class="chip-streak">${alert.streakDays}일 연속</span>
            <span class="chip-dates">${alert.startDate.substring(5)} ~ ${alert.endDate.substring(5)}${reasonStr}</span>
          `;
          chip.addEventListener('click', () => {
            openConsecutiveModal();
          });
          bannerList.appendChild(chip);
        });
      } else {
        banner.style.display = 'none';
      }
    }
  } catch (err) {
    console.error('Failed to load consecutive alerts:', err);
  }
}

function openConsecutiveModal() {
  const modal = document.getElementById('consecutive-modal');
  const countBadge = document.getElementById('consecutive-modal-count');
  const container = document.getElementById('consecutive-modal-list');
  if (!modal || !container) return;

  if (countBadge) {
    countBadge.textContent = `총 ${consecutiveAlerts.length}건의 3일 이상 연속 휴무`;
  }

  container.innerHTML = '';

  if (consecutiveAlerts.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:40px 20px;color:var(--gray-400);">
        <i class="ri-checkbox-circle-line" style="font-size:36px;color:var(--success);margin-bottom:8px;display:inline-block;"></i>
        <p style="font-size:14px;font-weight:700;">현재 3일 이상 연속으로 휴무를 신청한 팀원이 없습니다.</p>
      </div>
    `;
  } else {
    consecutiveAlerts.forEach(alert => {
      const card = document.createElement('div');
      card.className = 'consecutive-card';

      const reasonsBadge = alert.reasons.length > 0 
        ? `<div style="font-size:12px;color:#9f1239;font-weight:700;margin-bottom:10px;background:#fff1f2;padding:6px 12px;border-radius:6px;border:1px solid #fecdd3;">📌 픽스 사유: ${alert.reasons.join(', ')}</div>` : '';

      const gridId = `streak-grid-${alert.userId}-${alert.startDate.replace(/-/g, '')}`;

      card.innerHTML = `
        <div class="consecutive-card-top">
          <div class="consecutive-card-user">
            <span class="user-name">👤 ${alert.userName}</span>
            <span class="user-id">(${alert.username})</span>
          </div>
          <span class="streak-pill-lg">🔥 ${alert.streakDays}일 연속 휴무 (${alert.startDate} ~ ${alert.endDate})</span>
        </div>
        ${reasonsBadge}
        <div class="consecutive-dates-grid" id="${gridId}">
          <!-- date chips -->
        </div>
      `;

      const datesGrid = card.querySelector(`#${gridId}`);
      alert.details.forEach(d => {
        const item = document.createElement('div');
        item.className = 'consecutive-date-item' + (d.is_fixed ? ' is-fixed' : '');
        const dateObj = parseDate(d.date);
        const dayName = DAY_NAMES[dateObj.getDay()];
        const statusText = d.is_fixed ? `🔒 ${d.reason || '픽스'}` : '🌿 일반 휴무';

        item.innerHTML = `
          <div class="item-date">${d.date.substring(5)} (${dayName})</div>
          <div class="item-status" title="${d.reason || ''}">${statusText}</div>
        `;

        item.addEventListener('click', () => {
          modal.style.display = 'none';
          openAdminDayOffModal(alert.userId, alert.userName, d.date);
        });

        datesGrid.appendChild(item);
      });

      container.appendChild(card);
    });
  }

  modal.style.display = 'flex';
}

document.getElementById('btn-consecutive-alerts')?.addEventListener('click', () => {
  openConsecutiveModal();
});

document.getElementById('btn-open-consecutive-modal')?.addEventListener('click', () => {
  openConsecutiveModal();
});

document.getElementById('consecutive-modal-close')?.addEventListener('click', () => {
  document.getElementById('consecutive-modal').style.display = 'none';
});

document.getElementById('consecutive-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById('consecutive-modal').style.display = 'none';
  }
});

// ===== Main View Switcher (휴무 캘린더 <-> 휴가 신청) =====
function switchMainView(viewName, { reload = true } = {}) {
  const calView = document.getElementById('calendar-view');
  const vacView = document.getElementById('vacation-view');
  document.querySelectorAll('.main-nav-tab').forEach(tab => {
    tab.classList.toggle('active', tab.dataset.view === viewName);
  });

  if (calView) calView.style.display = viewName === 'calendar' ? 'block' : 'none';
  if (vacView) vacView.style.display = viewName === 'vacation' ? 'flex' : 'none';

  if (reload) {
    if (viewName === 'vacation') {
      loadVacationData();
    } else if (viewName === 'calendar') {
      loadWeekData();
    }
  }
}

document.querySelectorAll('.main-nav-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    switchMainView(tab.dataset.view);
  });
});

function jumpToCalendarDate(dateStr) {
  viewDate = parseDate(dateStr);
  switchMainView('calendar', { reload: true });
}

// ===== Vacation Application Form & Lists =====
function initVacationFormDates() {
  const startInput = document.getElementById('vac-start-date');
  const endInput = document.getElementById('vac-end-date');
  if (!startInput || !endInput) return;
  const todayStr = formatDate(new Date());
  if (!startInput.value) startInput.value = todayStr;
  if (!endInput.value) endInput.value = todayStr;
  updateVacationDaysPreview();
}

function updateVacationDaysPreview() {
  const typeEl = document.getElementById('vac-leave-type');
  const startEl = document.getElementById('vac-start-date');
  const endEl = document.getElementById('vac-end-date');
  const previewEl = document.getElementById('vac-days-preview');
  if (!typeEl || !startEl || !endEl || !previewEl) return;

  const isHalf = typeEl.value === '반차(오전)' || typeEl.value === '반차(오후)';
  if (isHalf) {
    if (startEl.value) endEl.value = startEl.value;
    endEl.disabled = true;
    previewEl.textContent = '0.5일 (반차)';
    return;
  }

  endEl.disabled = false;
  if (startEl.value && (!endEl.value || endEl.value < startEl.value)) {
    endEl.value = startEl.value;
  }

  if (startEl.value && endEl.value) {
    const start = parseDate(startEl.value);
    const end = parseDate(endEl.value);
    const diff = Math.round((end - start) / (24 * 60 * 60 * 1000)) + 1;
    previewEl.textContent = diff > 0 ? `${diff}일` : '날짜 확인';
  } else {
    previewEl.textContent = '0일';
  }
}

document.getElementById('vac-leave-type')?.addEventListener('change', updateVacationDaysPreview);
document.getElementById('vac-start-date')?.addEventListener('change', updateVacationDaysPreview);
document.getElementById('vac-end-date')?.addEventListener('change', updateVacationDaysPreview);

document.getElementById('vacation-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const leave_type = document.getElementById('vac-leave-type').value;
  const start_date = document.getElementById('vac-start-date').value;
  const end_date = document.getElementById('vac-end-date').value;
  const reason = document.getElementById('vac-reason').value.trim();

  if (!start_date || !end_date) {
    showToast('시작일과 종료일을 선택해주세요.', 'error');
    return;
  }
  if (!reason) {
    showToast('휴가 사유를 입력해주세요.', 'error');
    return;
  }

  try {
    const data = await api('/api/vacation', {
      method: 'POST',
      body: JSON.stringify({ leave_type, start_date, end_date, reason }),
    });
    showToast(data.message, 'success');
    document.getElementById('vac-reason').value = '';
    await loadVacationData();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

async function loadVacationData() {
  if (!currentUser) return;
  try {
    const data = await api('/api/vacation');
    myVacationRequests = data.myRequests || [];
    allVacationRequests = data.allRequests || [];
    const pendingCount = data.pendingCount || 0;

    updateVacationBadges(pendingCount);
    renderMyVacationList();
    if (currentUser.role === 'admin') {
      renderAdminVacationList();
    }
  } catch (err) {
    console.error('Failed to load vacation requests:', err);
  }
}

function updateVacationBadges(pendingCount) {
  const navBadge = document.getElementById('nav-vacation-badge');
  const adminBadge = document.getElementById('admin-vac-pending-badge');
  const isAdmin = currentUser?.role === 'admin';

  if (navBadge) {
    navBadge.textContent = pendingCount;
    navBadge.style.display = (isAdmin && pendingCount > 0) ? 'inline-block' : 'none';
  }
  if (adminBadge) {
    adminBadge.textContent = `대기 ${pendingCount}건`;
    adminBadge.style.display = (isAdmin && pendingCount > 0) ? 'inline-block' : 'none';
  }
}

function formatDateRangeText(req) {
  const s = parseDate(req.start_date);
  const sDay = DAY_NAMES[s.getDay()];
  if (req.start_date === req.end_date) {
    const dayLabel = (req.leave_type === '반차(오전)' || req.leave_type === '반차(오후)') ? '0.5일' : '1일';
    return `${req.start_date} (${sDay}) · ${dayLabel}`;
  }
  const e = parseDate(req.end_date);
  const eDay = DAY_NAMES[e.getDay()];
  return `${req.start_date} (${sDay}) ~ ${req.end_date} (${eDay}) · ${req.days_count}일`;
}

function getStatusBadgeHTML(status) {
  if (status === 'pending') return '<span class="vac-status-badge pending">⏳ 승인 대기</span>';
  if (status === 'approved') return '<span class="vac-status-badge approved">✅ 승인됨 (캘린더 반영)</span>';
  return '<span class="vac-status-badge rejected">❌ 반려됨</span>';
}

function renderMyVacationList() {
  const container = document.getElementById('my-vacation-list');
  const countBadge = document.getElementById('my-vac-count');
  if (!container) return;

  if (countBadge) countBadge.textContent = `${myVacationRequests.length}건`;
  container.innerHTML = '';

  if (myVacationRequests.length === 0) {
    container.innerHTML = '<div class="vac-empty">아직 신청한 휴가 내역이 없습니다.</div>';
    return;
  }

  myVacationRequests.forEach(req => {
    const item = document.createElement('div');
    item.className = `vac-item status-${req.status}`;

    const rejectNote = req.status === 'rejected' && req.reject_reason
      ? `<div class="vac-reject-note">반려 사유: ${escapeHtml(req.reject_reason)}</div>` : '';

    const createdStr = req.created_at ? new Date(req.created_at).toLocaleDateString('ko-KR') : '';

    let actionsHtml = '';
    if (req.status === 'pending') {
      actionsHtml = `<button type="button" class="btn btn-xs btn-outline btn-vac-cancel" data-id="${req.id}">신청 취소</button>`;
    } else if (req.status === 'approved') {
      actionsHtml = `<button type="button" class="btn btn-xs btn-outline btn-vac-jump" data-date="${req.start_date}"><i class="ri-calendar-event-line"></i> 캘린더 보기</button>`;
    }

    item.innerHTML = `
      <div class="vac-item-main">
        <div class="vac-item-top">
          <span class="vac-type-badge">${escapeHtml(req.leave_type)}</span>
          ${getStatusBadgeHTML(req.status)}
        </div>
        <div class="vac-item-dates">📅 ${formatDateRangeText(req)}</div>
        <div class="vac-item-reason">사유: ${escapeHtml(req.reason || '-')}</div>
        ${rejectNote}
        <div class="vac-item-meta">신청일: ${createdStr}</div>
      </div>
      <div class="vac-item-actions">${actionsHtml}</div>
    `;

    item.querySelector('.btn-vac-cancel')?.addEventListener('click', async () => {
      if (!confirm('이 휴가 신청을 취소하시겠습니까?')) return;
      try {
        const res = await api(`/api/vacation/${req.id}`, { method: 'DELETE' });
        showToast(res.message, 'success');
        await loadVacationData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    item.querySelector('.btn-vac-jump')?.addEventListener('click', () => {
      jumpToCalendarDate(req.start_date);
    });

    container.appendChild(item);
  });
}

function renderAdminVacationList() {
  const container = document.getElementById('admin-vacation-list');
  if (!container) return;

  const filtered = allVacationRequests.filter(r => adminVacFilter === 'all' || r.status === adminVacFilter);
  container.innerHTML = '';

  if (filtered.length === 0) {
    container.innerHTML = '<div class="vac-empty">해당 조건의 휴가 신청 내역이 없습니다.</div>';
    return;
  }

  filtered.forEach(req => {
    const item = document.createElement('div');
    item.className = `vac-item status-${req.status}`;

    const rejectNote = req.status === 'rejected' && req.reject_reason
      ? `<div class="vac-reject-note">반려 사유: ${escapeHtml(req.reject_reason)}</div>` : '';

    const createdStr = req.created_at ? new Date(req.created_at).toLocaleDateString('ko-KR') : '';

    let actionsHtml = '';
    if (req.status === 'pending') {
      actionsHtml = `
        <button type="button" class="btn btn-xs btn-success btn-vac-approve"><i class="ri-check-line"></i> 승인</button>
        <button type="button" class="btn btn-xs btn-danger btn-vac-reject"><i class="ri-close-line"></i> 반려</button>
      `;
    } else if (req.status === 'approved') {
      actionsHtml = `
        <button type="button" class="btn btn-xs btn-outline btn-vac-jump"><i class="ri-calendar-event-line"></i> 캘린더 보기</button>
        <button type="button" class="btn btn-xs btn-ghost btn-vac-revoke" title="승인을 취소하고 캘린더에서 제거"><i class="ri-arrow-go-back-line"></i> 승인 취소</button>
      `;
    } else {
      actionsHtml = `
        <button type="button" class="btn btn-xs btn-ghost btn-vac-delete"><i class="ri-delete-bin-line"></i> 삭제</button>
      `;
    }

    item.innerHTML = `
      <div class="vac-item-main">
        <div class="vac-item-top">
          <span class="vac-applicant">👤 ${escapeHtml(req.user_name)} <small>(${escapeHtml(req.username)})</small></span>
          <span class="vac-type-badge">${escapeHtml(req.leave_type)}</span>
          ${getStatusBadgeHTML(req.status)}
        </div>
        <div class="vac-item-dates">📅 ${formatDateRangeText(req)}</div>
        <div class="vac-item-reason">사유: ${escapeHtml(req.reason || '-')}</div>
        ${rejectNote}
        <div class="vac-item-meta">신청일: ${createdStr}</div>
      </div>
      <div class="vac-item-actions">${actionsHtml}</div>
    `;

    item.querySelector('.btn-vac-approve')?.addEventListener('click', async () => {
      if (!confirm(`${req.user_name} 님의 휴가(${req.start_date} ~ ${req.end_date})를 승인하시겠습니까?\n승인 즉시 휴무 캘린더에 자동 입력됩니다.`)) return;
      try {
        const res = await api(`/api/vacation/${req.id}/approve`, { method: 'POST' });
        showToast(res.message, 'success');
        await loadVacationData();
        await loadWeekData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    item.querySelector('.btn-vac-reject')?.addEventListener('click', () => {
      openRejectModal(req);
    });

    item.querySelector('.btn-vac-jump')?.addEventListener('click', () => {
      jumpToCalendarDate(req.start_date);
    });

    item.querySelector('.btn-vac-revoke')?.addEventListener('click', async () => {
      if (!confirm(`${req.user_name} 님의 휴가 승인을 취소하시겠습니까?\n휴무 캘린더에 자동 등록된 해당 날짜 휴무도 함께 제거됩니다.`)) return;
      try {
        const res = await api(`/api/vacation/${req.id}/revoke`, { method: 'POST' });
        showToast(res.message, 'success');
        await loadVacationData();
        await loadWeekData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    item.querySelector('.btn-vac-delete')?.addEventListener('click', async () => {
      if (!confirm('이 휴가 신청 기록을 삭제하시겠습니까?')) return;
      try {
        const res = await api(`/api/vacation/${req.id}`, { method: 'DELETE' });
        showToast(res.message, 'success');
        await loadVacationData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    container.appendChild(item);
  });
}

document.querySelectorAll('.vac-filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.vac-filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    adminVacFilter = btn.dataset.filter || 'all';
    renderAdminVacationList();
  });
});

function openRejectModal(req) {
  rejectTargetRequest = req;
  document.getElementById('vac-reject-info').textContent =
    `👤 ${req.user_name} (${req.leave_type} · ${req.start_date}${req.end_date !== req.start_date ? ' ~ ' + req.end_date : ''})`;
  document.getElementById('vac-reject-reason').value = '';
  document.getElementById('vacation-reject-modal').style.display = 'flex';
}

document.getElementById('vac-reject-modal-close')?.addEventListener('click', () => {
  document.getElementById('vacation-reject-modal').style.display = 'none';
});

document.getElementById('btn-vac-reject-cancel')?.addEventListener('click', () => {
  document.getElementById('vacation-reject-modal').style.display = 'none';
});

document.getElementById('vacation-reject-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById('vacation-reject-modal').style.display = 'none';
  }
});

document.getElementById('btn-vac-reject-confirm')?.addEventListener('click', async () => {
  if (!rejectTargetRequest) return;
  const reject_reason = document.getElementById('vac-reject-reason').value.trim();
  try {
    const res = await api(`/api/vacation/${rejectTargetRequest.id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reject_reason }),
    });
    document.getElementById('vacation-reject-modal').style.display = 'none';
    showToast(res.message, 'success');
    await loadVacationData();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ===== Web Push & In-App Notifications (주차별 휴무 신청 알림) =====
function isIOSDevice() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandaloneMode() {
  return window.navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function initPushSupport() {
  const btn = document.getElementById('btn-push-toggle');
  const reminderBar = document.getElementById('push-reminder-bar');
  if (!btn) return;

  // 아이폰/아이패드 사파리 일반 탭에서는 홈 화면에 추가해야 푸시가 활성화됨
  if (isIOSDevice() && !isStandaloneMode()) {
    btn.style.display = 'inline-flex';
    btn.classList.remove('btn-push-active');
    btn.innerHTML = '<i class="ri-smartphone-line"></i> 앱 설치 & 알림';
    if (reminderBar) {
      reminderBar.style.display = 'block';
      document.getElementById('push-reminder-text').innerHTML =
        '<i class="ri-smartphone-line"></i> 아이폰에서 사이트를 닫아도 알림을 받으려면 홈 화면에 추가해 주세요!';
    }
    maybeShowPushPrompt('ios_install');
    return;
  }

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    btn.style.display = 'none';
    if (reminderBar) reminderBar.style.display = 'none';
    return;
  }

  try {
    swRegistration = await navigator.serviceWorker.register('/sw.js');
    btn.style.display = 'inline-flex';
    const isSubscribed = await refreshPushButtonState();
    if (!isSubscribed) {
      maybeShowPushPrompt('standard');
    }
  } catch (err) {
    console.error('SW registration failed:', err);
    btn.style.display = 'none';
  }
}

async function refreshPushButtonState() {
  const btn = document.getElementById('btn-push-toggle');
  const reminderBar = document.getElementById('push-reminder-bar');
  const testBtn = document.getElementById('btn-push-test');
  if (!btn || !swRegistration) return false;

  const sub = await swRegistration.pushManager.getSubscription();
  if (sub) {
    btn.classList.add('btn-push-active');
    btn.innerHTML = '<i class="ri-notification-2-fill"></i> 푸시 켜짐';
    if (reminderBar) reminderBar.style.display = 'none';
    if (testBtn) testBtn.style.display = 'inline-flex';
    return true;
  } else {
    btn.classList.remove('btn-push-active');
    btn.innerHTML = '<i class="ri-notification-off-line"></i> 푸시 알림 켜기';
    if (reminderBar) {
      reminderBar.style.display = 'block';
      document.getElementById('push-reminder-text').innerHTML =
        '<i class="ri-notification-badge-line"></i> 사이트를 닫아도 휴무 신청 알림을 받을 수 있어요!';
    }
    if (testBtn) testBtn.style.display = 'none';
    return false;
  }
}

async function enableWebPush() {
  if (isIOSDevice() && !isStandaloneMode()) {
    openPushPromptModal('ios_install');
    return false;
  }

  if (!swRegistration) {
    showToast('이 브라우저는 푸시 알림을 지원하지 않습니다.', 'error');
    return false;
  }

  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      openPushPromptModal('denied');
      return false;
    }

    const { publicKey } = await api('/api/notifications/vapid-public-key');
    const sub = await swRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });

    await api('/api/notifications/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription: sub.toJSON() }),
    });

    localStorage.removeItem('dayoff_push_prompt_dismissed_at');
    showToast('알림 설정 완료! 이제 사이트를 닫아두어도 알림이 도착합니다.', 'success');
    await refreshPushButtonState();
    return true;
  } catch (err) {
    console.error(err);
    showToast('푸시 알림 설정 중 오류가 발생했습니다.', 'error');
    return false;
  }
}

async function disableWebPush() {
  if (!swRegistration) return;
  try {
    const existing = await swRegistration.pushManager.getSubscription();
    if (existing) {
      await api('/api/notifications/unsubscribe', {
        method: 'DELETE',
        body: JSON.stringify({ endpoint: existing.endpoint }),
      });
      await existing.unsubscribe();
      showToast('브라우저 푸시 알림이 꺼졌습니다.', 'success');
      await refreshPushButtonState();
    }
  } catch (err) {
    console.error(err);
    showToast('푸시 알림 해제 중 오류가 발생했습니다.', 'error');
  }
}

function maybeShowPushPrompt(mode) {
  const dismissedAt = Number(localStorage.getItem('dayoff_push_prompt_dismissed_at') || 0);
  const oneDayMs = 24 * 60 * 60 * 1000;
  if (dismissedAt && (Date.now() - dismissedAt) < oneDayMs) return;
  if (mode === 'standard' && typeof Notification !== 'undefined' && Notification.permission === 'denied') return;
  openPushPromptModal(mode);
}

function openPushPromptModal(mode) {
  const modal = document.getElementById('push-prompt-modal');
  const body = document.getElementById('push-prompt-body');
  const footer = document.getElementById('push-prompt-footer');
  if (!modal || !body || !footer) return;

  if (mode === 'ios_install') {
    body.innerHTML = `
      <div class="push-hero">
        <div class="push-hero-icon"><i class="ri-smartphone-line"></i></div>
        <h4>아이폰 앱 설치로 백그라운드 알림 받기</h4>
        <p>아이폰(Safari)은 홈 화면에 추가해야 사이트를 닫아도<br>잠금화면 푸시 알림을 받을 수 있습니다.</p>
        <div class="ios-guide-steps">
          <div class="ios-guide-step"><span class="ios-step-num">1</span> <span>브라우저 메뉴의 <strong>공유 버튼 (📤)</strong>을 눌러주세요.</span></div>
          <div class="ios-guide-step"><span class="ios-step-num">2</span> <span>메뉴에서 <strong>'홈 화면에 추가'</strong>를 눌러 추가해 주세요.</span></div>
          <div class="ios-guide-step"><span class="ios-step-num">3</span> <span>홈 화면에 생긴 <strong>🌸 휴무 캘린더</strong> 아이콘으로 열어 <strong>[알림 켜기]</strong>를 눌러주세요!</span></div>
        </div>
      </div>
    `;
    footer.innerHTML = `<button type="button" class="btn btn-primary btn-full" id="btn-push-prompt-later">확인했습니다</button>`;
  } else if (mode === 'denied') {
    body.innerHTML = `
      <div class="push-hero">
        <div class="push-hero-icon"><i class="ri-lock-line"></i></div>
        <h4>브라우저 알림 권한이 차단되어 있습니다</h4>
        <p>주소창 왼쪽의 <strong>자물쇠 / 설정 아이콘</strong>을 눌러<br><strong>'알림 → 허용'</strong>으로 변경한 뒤 다시 시도해 주세요.</p>
      </div>
    `;
    footer.innerHTML = `<button type="button" class="btn btn-primary btn-full" id="btn-push-prompt-later">확인</button>`;
  } else {
    body.innerHTML = `
      <div class="push-hero">
        <div class="push-hero-icon"><i class="ri-notification-2-fill"></i></div>
        <h4>사이트를 닫아도 휴무 알림 받기</h4>
        <p>관리자가 <strong>'휴무 신청해주세요'</strong> 알림을 보낼 때<br>웹사이트를 보고 있지 않아도 휴대폰·PC 화면에<br>바로 알림을 띄워드립니다.</p>
      </div>
    `;
    footer.innerHTML = `
      <button type="button" class="btn btn-ghost" id="btn-push-prompt-later">나중에</button>
      <button type="button" class="btn btn-primary" id="btn-push-prompt-allow"><i class="ri-notification-2-line"></i> 지금 바로 알림 켜기</button>
    `;
  }

  footer.querySelector('#btn-push-prompt-later')?.addEventListener('click', () => {
    localStorage.setItem('dayoff_push_prompt_dismissed_at', String(Date.now()));
    modal.style.display = 'none';
  });

  footer.querySelector('#btn-push-prompt-allow')?.addEventListener('click', async () => {
    modal.style.display = 'none';
    await enableWebPush();
  });

  modal.style.display = 'flex';
}

document.getElementById('push-prompt-close')?.addEventListener('click', () => {
  localStorage.setItem('dayoff_push_prompt_dismissed_at', String(Date.now()));
  document.getElementById('push-prompt-modal').style.display = 'none';
});

document.getElementById('push-prompt-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    localStorage.setItem('dayoff_push_prompt_dismissed_at', String(Date.now()));
    document.getElementById('push-prompt-modal').style.display = 'none';
  }
});

document.getElementById('btn-push-toggle')?.addEventListener('click', async () => {
  if (isIOSDevice() && !isStandaloneMode()) {
    openPushPromptModal('ios_install');
    return;
  }
  if (!swRegistration) return;
  const existing = await swRegistration.pushManager.getSubscription();
  if (existing) {
    if (confirm('현재 기기의 푸시 알림을 끄시겠습니까?')) {
      await disableWebPush();
    }
  } else {
    await enableWebPush();
  }
});

document.getElementById('btn-push-reminder-enable')?.addEventListener('click', async () => {
  await enableWebPush();
});

document.getElementById('btn-push-test')?.addEventListener('click', async () => {
  try {
    const res = await api('/api/notifications/test-self', { method: 'POST' });
    showToast(res.message, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

async function loadNotifications({ isPoll = false } = {}) {
  if (!currentUser) return;
  try {
    const data = await api('/api/notifications');
    const prevTopId = knownLatestNotifId;
    notifications = data.notifications || [];
    unreadNotifCount = data.unreadCount || 0;

    if (notifications.length > 0) {
      knownLatestNotifId = notifications[0].id;
    }

    // 실시간 폴링 중 새 알림이 도착하면 즉시 토스트 안내
    if (isPoll && prevTopId !== null && notifications.length > 0) {
      const newest = notifications[0];
      if (newest.id > prevTopId && !newest.is_read) {
        showToast(`📢 ${newest.message}`, 'success');
      }
    }

    updateNotificationUI();
  } catch (err) {
    console.error('Failed to load notifications:', err);
  }
}

function updateNotificationUI() {
  const badge = document.getElementById('notif-unread-badge');
  if (badge) {
    badge.textContent = unreadNotifCount;
    badge.style.display = unreadNotifCount > 0 ? 'inline-flex' : 'none';
  }

  // 읽지 않은 가장 최신 공지 배너 표시
  const bannerWrap = document.getElementById('member-notice-banner');
  if (!bannerWrap) return;

  const unreadList = notifications.filter(n => !n.is_read);
  if (unreadList.length === 0) {
    bannerWrap.style.display = 'none';
    bannerWrap.innerHTML = '';
    return;
  }

  const latest = unreadList[0];
  const extraCount = unreadList.length > 1 ? ` 외 ${unreadList.length - 1}건` : '';
  const createdStr = latest.created_at ? new Date(latest.created_at).toLocaleString('ko-KR') : '';

  bannerWrap.style.display = 'block';
  bannerWrap.innerHTML = `
    <div class="member-notice-banner">
      <div class="member-notice-left">
        <div class="member-notice-icon"><i class="ri-megaphone-fill"></i></div>
        <div>
          <div class="member-notice-text">${escapeHtml(latest.message)}${extraCount}</div>
          <div class="member-notice-sub">${escapeHtml(latest.title)} · ${createdStr}</div>
        </div>
      </div>
      <div class="member-notice-actions">
        ${latest.start_date ? `<button type="button" class="btn btn-xs btn-primary" id="btn-banner-go-week"><i class="ri-calendar-check-line"></i> 해당 주차 신청하기</button>` : ''}
        <button type="button" class="btn btn-xs btn-outline" id="btn-banner-read">확인</button>
      </div>
    </div>
  `;

  bannerWrap.querySelector('#btn-banner-go-week')?.addEventListener('click', async () => {
    await markNotificationRead(latest.id);
    if (latest.start_date) {
      jumpToCalendarDate(latest.start_date);
    }
  });

  bannerWrap.querySelector('#btn-banner-read')?.addEventListener('click', async () => {
    await markNotificationRead(latest.id);
  });
}

async function markNotificationRead(notifId) {
  try {
    await api(`/api/notifications/${notifId}/read`, { method: 'POST' });
    await loadNotifications({ isPoll: false });
  } catch (err) {
    console.error(err);
  }
}

// 알림함 모달 열기
document.getElementById('btn-notifications')?.addEventListener('click', async () => {
  await loadNotifications({ isPoll: false });
  renderNotificationsModal();
  document.getElementById('notifications-modal').style.display = 'flex';
});

function renderNotificationsModal() {
  const list = document.getElementById('notifications-list');
  if (!list) return;
  list.innerHTML = '';

  if (notifications.length === 0) {
    list.innerHTML = '<div class="vac-empty">받은 알림이 아직 없습니다.</div>';
    return;
  }

  notifications.forEach(n => {
    const item = document.createElement('div');
    item.className = 'notif-item' + (n.is_read ? '' : ' unread');
    const createdStr = n.created_at ? new Date(n.created_at).toLocaleString('ko-KR') : '';

    item.innerHTML = `
      <div class="vac-item-main">
        <div class="vac-item-top">
          ${!n.is_read ? '<span class="vac-status-badge pending">NEW</span>' : '<span class="vac-status-badge approved">읽음</span>'}
          <strong style="font-size:13px;color:var(--gray-900);">${escapeHtml(n.title)}</strong>
        </div>
        <div class="vac-item-dates" style="font-size:13px;">${escapeHtml(n.message)}</div>
        <div class="vac-item-meta">${escapeHtml(n.sender_name || '관리자')} · ${createdStr}</div>
      </div>
      <div class="vac-item-actions">
        ${n.start_date ? `<button type="button" class="btn btn-xs btn-primary btn-notif-go"><i class="ri-calendar-event-line"></i> 해당 주차 이동</button>` : ''}
        ${!n.is_read ? `<button type="button" class="btn btn-xs btn-outline btn-notif-read">읽음</button>` : ''}
      </div>
    `;

    item.querySelector('.btn-notif-go')?.addEventListener('click', async () => {
      document.getElementById('notifications-modal').style.display = 'none';
      if (!n.is_read) await markNotificationRead(n.id);
      if (n.start_date) jumpToCalendarDate(n.start_date);
    });

    item.querySelector('.btn-notif-read')?.addEventListener('click', async () => {
      await markNotificationRead(n.id);
      renderNotificationsModal();
    });

    list.appendChild(item);
  });
}

document.getElementById('btn-notif-read-all')?.addEventListener('click', async () => {
  try {
    await api('/api/notifications/read-all', { method: 'POST' });
    await loadNotifications({ isPoll: false });
    renderNotificationsModal();
    showToast('모든 알림을 읽음 처리했습니다.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('notif-modal-close')?.addEventListener('click', () => {
  document.getElementById('notifications-modal').style.display = 'none';
});

document.getElementById('notifications-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById('notifications-modal').style.display = 'none';
  }
});

// 관리자: 주차별 "휴무 신청해주세요" 알림 발송 모달
document.getElementById('btn-notify-week')?.addEventListener('click', async () => {
  if (!currentWeek) return;

  const [, sm, sd] = currentWeek.start_date.split('-').map(Number);
  const [, em, ed] = currentWeek.end_date.split('-').map(Number);
  const rangeStr = `${sm}월 ${sd}일 ~ ${em}월 ${ed}일`;

  document.getElementById('notify-week-range').textContent = `📅 대상 기간: ${rangeStr} (${currentWeek.start_date} ~ ${currentWeek.end_date})`;
  document.getElementById('notify-week-message').value = `${rangeStr} 휴무 신청해주세요!`;
  document.getElementById('notify-stats-info').textContent = '가입자 정보 확인 중...';
  document.getElementById('notify-week-modal').style.display = 'flex';

  try {
    const stats = await api('/api/notifications/stats');
    document.getElementById('notify-stats-info').textContent =
      `👥 가입 팀원 ${stats.memberCount}명에게 앱 내 알림 전달 (실시간 푸시 알림 구독자: ${stats.pushUserCount}명)`;
  } catch {
    document.getElementById('notify-stats-info').textContent = '👥 모든 가입 팀원에게 알림이 발송됩니다.';
  }
});

document.getElementById('notify-modal-close')?.addEventListener('click', () => {
  document.getElementById('notify-week-modal').style.display = 'none';
});

document.getElementById('btn-notify-cancel')?.addEventListener('click', () => {
  document.getElementById('notify-week-modal').style.display = 'none';
});

document.getElementById('notify-week-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById('notify-week-modal').style.display = 'none';
  }
});

document.getElementById('btn-notify-confirm')?.addEventListener('click', async () => {
  if (!currentWeek) return;
  const message = document.getElementById('notify-week-message').value.trim();
  const btn = document.getElementById('btn-notify-confirm');

  try {
    if (btn) btn.disabled = true;
    const res = await api('/api/notifications/send-week', {
      method: 'POST',
      body: JSON.stringify({ weekId: currentWeek.id, message }),
    });
    document.getElementById('notify-week-modal').style.display = 'none';
    showToast(res.message, 'success');
    await loadNotifications({ isPoll: false });
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
});

// ===== Start =====
init();
