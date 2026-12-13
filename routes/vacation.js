const express = require('express');
const db = require('../database');
const { authMiddleware, adminMiddleware } = require('../middleware');
const { formatYMD, parseYMD, getOrCreateWeek } = require('./weekHelper');

const router = express.Router();

const ALLOWED_LEAVE_TYPES = ['연차', '반차(오전)', '반차(오후)', '월차', '병가', '경조사', '기타'];

function isValidYMD(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const d = parseYMD(str);
  return formatYMD(d) === str;
}

function getDateRangeArray(startStr, endStr) {
  const start = parseYMD(startStr);
  const end = parseYMD(endStr);
  const diffDays = Math.round((end - start) / (24 * 60 * 60 * 1000)) + 1;
  const dates = [];
  for (let i = 0; i < diffDays; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    dates.push(formatYMD(d));
  }
  return dates;
}

// 휴가 신청 목록 조회 (관리자: 전체, 일반 팀원: 본인 신청 내역만)
router.get('/', authMiddleware, async (req, res) => {
  try {
    let myRequests = await db.queryAll(`
      SELECT v.*, u.name as user_name, u.username, r.name as reviewer_name
      FROM vacation_requests v
      JOIN users u ON v.user_id = u.id
      LEFT JOIN users r ON v.reviewed_by = r.id
      WHERE v.user_id = ?
      ORDER BY v.created_at DESC, v.id DESC
    `, [req.user.id]);

    let allRequests = [];
    let pendingCount = 0;

    if (req.user.role === 'admin') {
      allRequests = await db.queryAll(`
        SELECT v.*, u.name as user_name, u.username, r.name as reviewer_name
        FROM vacation_requests v
        JOIN users u ON v.user_id = u.id
        LEFT JOIN users r ON v.reviewed_by = r.id
        ORDER BY
          CASE WHEN v.status = 'pending' THEN 0 WHEN v.status = 'approved' THEN 1 ELSE 2 END,
          v.created_at DESC,
          v.id DESC
      `);
      pendingCount = allRequests.filter(item => item.status === 'pending').length;
    }

    res.json({ myRequests, allRequests, pendingCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '휴가 신청 목록을 불러오는 중 오류가 발생했습니다.' });
  }
});

// 대기 중인 휴가 신청 건수만 빠르게 조회 (배지 표시용)
router.get('/pending-count', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.json({ pendingCount: 0 });
    }
    const row = await db.queryOne(
      "SELECT COUNT(*) as count FROM vacation_requests WHERE status = 'pending'"
    );
    res.json({ pendingCount: parseInt(row?.count, 10) || 0 });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
});

// 휴가 신청 등록 (팀원 / 관리자 공용)
router.post('/', authMiddleware, async (req, res) => {
  const { leave_type, start_date, end_date, reason } = req.body;
  const type = ALLOWED_LEAVE_TYPES.includes(leave_type) ? leave_type : '연차';

  if (!isValidYMD(start_date) || !isValidYMD(end_date)) {
    return res.status(400).json({ error: '올바른 시작일과 종료일을 선택해주세요.' });
  }

  const finalEndDate = (type === '반차(오전)' || type === '반차(오후)') ? start_date : end_date;
  const start = parseYMD(start_date);
  const end = parseYMD(finalEndDate);
  const diffDays = Math.round((end - start) / (24 * 60 * 60 * 1000)) + 1;

  if (diffDays < 1) {
    return res.status(400).json({ error: '종료일은 시작일보다 빠를 수 없습니다.' });
  }
  if (diffDays > 60) {
    return res.status(400).json({ error: '한 번에 최대 60일까지 신청 가능합니다.' });
  }

  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmedReason) {
    return res.status(400).json({ error: '휴가 사유를 입력해주세요.' });
  }

  try {
    // 겹치는 대기중/승인된 휴가 확인
    const overlap = await db.queryOne(`
      SELECT id, start_date, end_date, status
      FROM vacation_requests
      WHERE user_id = ?
        AND status IN ('pending', 'approved')
        AND start_date <= ?
        AND end_date >= ?
    `, [req.user.id, finalEndDate, start_date]);

    if (overlap) {
      return res.status(400).json({
        error: `이미 해당 기간(${overlap.start_date} ~ ${overlap.end_date})에 ${overlap.status === 'approved' ? '승인된' : '신청 중인'} 휴가가 있습니다.`
      });
    }

    await db.execute(
      `INSERT INTO vacation_requests (user_id, leave_type, start_date, end_date, days_count, reason, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [req.user.id, type, start_date, finalEndDate, diffDays, trimmedReason]
    );

    res.json({ message: '휴가 신청이 완료되었습니다. 관리자 승인 후 휴무 캘린더에 자동 반영됩니다.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '휴가 신청 중 서버 오류가 발생했습니다.' });
  }
});

// 휴가 신청 승인 (관리자 전용 -> 승인 즉시 휴무 캘린더(day_offs) 자동 입력)
router.post('/:id/approve', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const vacReq = await db.queryOne(`
      SELECT v.*, u.name as user_name
      FROM vacation_requests v
      JOIN users u ON v.user_id = u.id
      WHERE v.id = ?
    `, [req.params.id]);

    if (!vacReq) {
      return res.status(404).json({ error: '해당 휴가 신청을 찾을 수 없습니다.' });
    }
    if (vacReq.status === 'approved') {
      return res.status(400).json({ error: '이미 승인된 휴가 신청입니다.' });
    }

    const dates = getDateRangeArray(vacReq.start_date, vacReq.end_date);
    const calendarReason = vacReq.reason ? `${vacReq.leave_type}: ${vacReq.reason}` : vacReq.leave_type;

    for (const dateStr of dates) {
      const week = await getOrCreateWeek(dateStr);
      const existing = await db.queryOne(
        'SELECT id FROM day_offs WHERE user_id = ? AND date = ?',
        [vacReq.user_id, dateStr]
      );

      if (existing) {
        await db.execute(
          'UPDATE day_offs SET is_fixed = 1, reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [calendarReason, existing.id]
        );
      } else {
        await db.execute(
          'INSERT INTO day_offs (user_id, date, week_id, is_fixed, reason) VALUES (?, ?, ?, 1, ?)',
          [vacReq.user_id, dateStr, week.id, calendarReason]
        );
      }
    }

    await db.execute(
      `UPDATE vacation_requests
       SET status = 'approved', reject_reason = NULL, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [req.user.id, vacReq.id]
    );

    res.json({
      message: `${vacReq.user_name} 님의 휴가(${dates.length}일)가 승인되어 휴무 캘린더에 자동 반영되었습니다.`
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '휴가 승인 처리 중 서버 오류가 발생했습니다.' });
  }
});

// 휴가 신청 반려 (관리자 전용)
router.post('/:id/reject', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const vacReq = await db.queryOne(`
      SELECT v.*, u.name as user_name
      FROM vacation_requests v
      JOIN users u ON v.user_id = u.id
      WHERE v.id = ?
    `, [req.params.id]);

    if (!vacReq) {
      return res.status(404).json({ error: '해당 휴가 신청을 찾을 수 없습니다.' });
    }
    if (vacReq.status === 'approved') {
      return res.status(400).json({ error: '이미 승인된 신청입니다. 먼저 승인을 취소해주세요.' });
    }

    const rejectReason = typeof req.body?.reject_reason === 'string' ? req.body.reject_reason.trim() : '';

    await db.execute(
      `UPDATE vacation_requests
       SET status = 'rejected', reject_reason = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [rejectReason || null, req.user.id, vacReq.id]
    );

    res.json({ message: `${vacReq.user_name} 님의 휴가 신청을 반려했습니다.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '휴가 반려 처리 중 서버 오류가 발생했습니다.' });
  }
});

// 승인 취소 (관리자 전용 -> 캘린더에 자동 반영된 날짜 삭제 후 대기 상태로 복귀)
router.post('/:id/revoke', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const vacReq = await db.queryOne(`
      SELECT v.*, u.name as user_name
      FROM vacation_requests v
      JOIN users u ON v.user_id = u.id
      WHERE v.id = ?
    `, [req.params.id]);

    if (!vacReq) {
      return res.status(404).json({ error: '해당 휴가 신청을 찾을 수 없습니다.' });
    }
    if (vacReq.status !== 'approved') {
      return res.status(400).json({ error: '승인 상태인 휴가만 취소할 수 있습니다.' });
    }

    const dates = getDateRangeArray(vacReq.start_date, vacReq.end_date);
    for (const dateStr of dates) {
      await db.execute('DELETE FROM day_offs WHERE user_id = ? AND date = ?', [vacReq.user_id, dateStr]);
    }

    await db.execute(
      `UPDATE vacation_requests
       SET status = 'pending', reviewed_by = NULL, reviewed_at = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [vacReq.id]
    );

    res.json({
      message: `${vacReq.user_name} 님의 휴가 승인이 취소되고 휴무 캘린더에서도 제거되었습니다.`
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '승인 취소 중 서버 오류가 발생했습니다.' });
  }
});

// 휴가 신청 취소/삭제 (본인은 대기중 건만 취소 가능, 관리자는 비승인 건 삭제 가능)
router.delete('/:id', authMiddleware, async (req, res) => {
  try {
    const vacReq = await db.queryOne('SELECT * FROM vacation_requests WHERE id = ?', [req.params.id]);
    if (!vacReq) {
      return res.status(404).json({ error: '해당 휴가 신청을 찾을 수 없습니다.' });
    }

    const isOwner = Number(vacReq.user_id) === Number(req.user.id);
    const isAdmin = req.user.role === 'admin';

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: '삭제 권한이 없습니다.' });
    }

    if (vacReq.status === 'approved') {
      return res.status(400).json({ error: '승인된 휴가 내역은 먼저 승인을 취소해야 삭제할 수 있습니다.' });
    }

    if (!isAdmin && vacReq.status !== 'pending') {
      return res.status(400).json({ error: '이미 처리된 신청은 취소할 수 없습니다.' });
    }

    await db.execute('DELETE FROM vacation_requests WHERE id = ?', [vacReq.id]);
    res.json({ message: '휴가 신청 내역이 취소(삭제)되었습니다.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '삭제 중 서버 오류가 발생했습니다.' });
  }
});

module.exports = router;
