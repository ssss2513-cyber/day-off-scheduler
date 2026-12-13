const express = require('express');
const webPush = require('web-push');
const db = require('../database');
const { authMiddleware, adminMiddleware } = require('../middleware');

const router = express.Router();

let cachedVapidKeys = null;

async function ensureVapidKeys() {
  if (cachedVapidKeys) return cachedVapidKeys;

  const pubRow = await db.queryOne("SELECT value FROM app_settings WHERE key = 'vapid_public_key'");
  const privRow = await db.queryOne("SELECT value FROM app_settings WHERE key = 'vapid_private_key'");

  let publicKey = pubRow?.value;
  let privateKey = privRow?.value;

  if (!publicKey || !privateKey) {
    const keys = webPush.generateVAPIDKeys();
    publicKey = keys.publicKey;
    privateKey = keys.privateKey;
    try {
      await db.execute("INSERT INTO app_settings (key, value) VALUES ('vapid_public_key', ?)", [publicKey]);
      await db.execute("INSERT INTO app_settings (key, value) VALUES ('vapid_private_key', ?)", [privateKey]);
    } catch {
      const p2 = await db.queryOne("SELECT value FROM app_settings WHERE key = 'vapid_public_key'");
      const pr2 = await db.queryOne("SELECT value FROM app_settings WHERE key = 'vapid_private_key'");
      if (p2?.value && pr2?.value) {
        publicKey = p2.value;
        privateKey = pr2.value;
      }
    }
  }

  webPush.setVapidDetails('mailto:admin@dayoff.app', publicKey, privateKey);
  cachedVapidKeys = { publicKey, privateKey };
  return cachedVapidKeys;
}

// 공개 VAPID 키 조회
router.get('/vapid-public-key', authMiddleware, async (req, res) => {
  try {
    const { publicKey } = await ensureVapidKeys();
    res.json({ publicKey });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '푸시 키 조회 중 오류가 발생했습니다.' });
  }
});

// 웹 푸시 구독 등록
router.post('/subscribe', authMiddleware, async (req, res) => {
  const { subscription } = req.body;
  if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    return res.status(400).json({ error: '유효한 푸시 구독 정보가 아닙니다.' });
  }

  try {
    const existing = await db.queryOne('SELECT id FROM push_subscriptions WHERE endpoint = ?', [subscription.endpoint]);
    if (existing) {
      await db.execute(
        'UPDATE push_subscriptions SET user_id = ?, p256dh = ?, auth = ? WHERE id = ?',
        [req.user.id, subscription.keys.p256dh, subscription.keys.auth, existing.id]
      );
    } else {
      await db.execute(
        'INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)',
        [req.user.id, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
      );
    }
    res.json({ message: '푸시 알림이 활성화되었습니다.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '푸시 구독 저장 중 오류가 발생했습니다.' });
  }
});

// 웹 푸시 구독 해제
router.delete('/unsubscribe', authMiddleware, async (req, res) => {
  const { endpoint } = req.body || {};
  try {
    if (endpoint) {
      await db.execute('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', [req.user.id, endpoint]);
    } else {
      await db.execute('DELETE FROM push_subscriptions WHERE user_id = ?', [req.user.id]);
    }
    res.json({ message: '푸시 알림이 해제되었습니다.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '푸시 구독 해제 중 오류가 발생했습니다.' });
  }
});

// 알림 발송 전 통계 (가입자 수 및 푸시 구독 기기 수)
router.get('/stats', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const memberRow = await db.queryOne('SELECT COUNT(*) as count FROM users WHERE id != ?', [req.user.id]);
    const subRow = await db.queryOne('SELECT COUNT(DISTINCT user_id) as count FROM push_subscriptions WHERE user_id != ?', [req.user.id]);
    res.json({
      memberCount: parseInt(memberRow?.count, 10) || 0,
      pushUserCount: parseInt(subRow?.count, 10) || 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '알림 대상 조회 중 오류가 발생했습니다.' });
  }
});

// 내 알림 목록 & 읽지 않은 알림 개수 조회
router.get('/', authMiddleware, async (req, res) => {
  try {
    const rows = await db.queryAll(`
      SELECT n.*, u.name as sender_name,
        CASE WHEN nr.id IS NOT NULL THEN 1 ELSE 0 END as is_read
      FROM notifications n
      LEFT JOIN users u ON n.sender_id = u.id
      LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = ?
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT 20
    `, [req.user.id]);

    const notifications = rows.map(r => ({
      ...r,
      is_read: Number(r.is_read) === 1
    }));
    const unreadCount = notifications.filter(n => !n.is_read).length;

    res.json({ notifications, unreadCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '알림 목록을 불러오는 중 오류가 발생했습니다.' });
  }
});

// 특정 알림 읽음 처리
router.post('/:id/read', authMiddleware, async (req, res) => {
  try {
    const notifId = Number(req.params.id);
    const existing = await db.queryOne(
      'SELECT id FROM notification_reads WHERE notification_id = ? AND user_id = ?',
      [notifId, req.user.id]
    );
    if (!existing) {
      await db.execute(
        'INSERT INTO notification_reads (notification_id, user_id) VALUES (?, ?)',
        [notifId, req.user.id]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '알림 읽음 처리 중 오류가 발생했습니다.' });
  }
});

// 모든 알림 읽음 처리
router.post('/read-all', authMiddleware, async (req, res) => {
  try {
    const unread = await db.queryAll(`
      SELECT n.id
      FROM notifications n
      LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = ?
      WHERE nr.id IS NULL
    `, [req.user.id]);

    for (const row of unread) {
      await db.execute(
        'INSERT INTO notification_reads (notification_id, user_id) VALUES (?, ?)',
        [row.id, req.user.id]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '모두 읽음 처리 중 오류가 발생했습니다.' });
  }
});

// 관리자: 특정 주차 "휴무 신청해주세요" 알림 발송
router.post('/send-week', authMiddleware, adminMiddleware, async (req, res) => {
  const { weekId, message } = req.body;
  if (!weekId) {
    return res.status(400).json({ error: '주차 정보가 필요합니다.' });
  }

  try {
    const week = await db.queryOne('SELECT * FROM weeks WHERE id = ?', [weekId]);
    if (!week) {
      return res.status(404).json({ error: '해당 주차를 찾을 수 없습니다.' });
    }

    const [, sm, sd] = week.start_date.split('-').map(Number);
    const [, em, ed] = week.end_date.split('-').map(Number);
    const rangeStr = `${sm}월 ${sd}일 ~ ${em}월 ${ed}일`;
    const title = `📢 ${rangeStr} 휴무 신청 요청`;
    const bodyMsg = (typeof message === 'string' && message.trim())
      ? message.trim()
      : `${rangeStr} 휴무 신청해주세요!`;

    const ins = await db.execute(
      `INSERT INTO notifications (week_id, sender_id, title, message, start_date, end_date)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [week.id, req.user.id, title, bodyMsg, week.start_date, week.end_date]
    );

    // 발송한 관리자 본인 화면에서는 바로 읽음 처리 (발송 기록은 알림함에서 확인 가능)
    if (ins.lastInsertRowid) {
      await db.execute(
        'INSERT INTO notification_reads (notification_id, user_id) VALUES (?, ?)',
        [ins.lastInsertRowid, req.user.id]
      );
    }

    const memberRow = await db.queryOne('SELECT COUNT(*) as count FROM users WHERE id != ?', [req.user.id]);
    const memberCount = parseInt(memberRow?.count, 10) || 0;

    // 웹 푸시 구독자에게 실시간 OS/브라우저 푸시 발송
    let pushSentCount = 0;
    const subs = await db.queryAll('SELECT * FROM push_subscriptions WHERE user_id != ?', [req.user.id]);
    if (subs.length > 0) {
      await ensureVapidKeys();
      const payload = JSON.stringify({
        title,
        body: bodyMsg,
        startDate: week.start_date,
        url: `/?weekStart=${week.start_date}`
      });

      await Promise.all(subs.map(async (sub) => {
        try {
          await webPush.sendNotification({
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth }
          }, payload);
          pushSentCount++;
        } catch (err) {
          // 만료되었거나 해제된 구독은 자동 정리
          if (err.statusCode === 404 || err.statusCode === 410) {
            await db.execute('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]).catch(() => {});
          }
        }
      }));
    }

    res.json({
      message: `가입자 ${memberCount}명에게 휴무 신청 알림이 발송되었습니다.${pushSentCount > 0 ? ` (푸시 알림 ${pushSentCount}대 전송)` : ''}`,
      memberCount,
      pushSentCount
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '알림 발송 중 서버 오류가 발생했습니다.' });
  }
});

// 내 기기로 테스트 푸시 발송
router.post('/test-self', authMiddleware, async (req, res) => {
  try {
    const subs = await db.queryAll('SELECT * FROM push_subscriptions WHERE user_id = ?', [req.user.id]);
    if (subs.length === 0) {
      return res.status(400).json({ error: '먼저 이 기기에서 푸시 알림을 켜주세요.' });
    }

    await ensureVapidKeys();
    const payload = JSON.stringify({
      title: '🌸 휴무 캘린더 테스트 알림',
      body: '정상 작동 중입니다! 사이트를 닫아두어도 이런 알림이 도착합니다.',
      url: '/'
    });

    let sent = 0;
    await Promise.all(subs.map(async (sub) => {
      try {
        await webPush.sendNotification({
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth }
        }, payload);
        sent++;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          await db.execute('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]).catch(() => {});
        }
      }
    }));

    if (sent === 0) {
      return res.status(400).json({ error: '만료된 구독이 정리되었습니다. 푸시 알림을 다시 켜주세요.' });
    }
    res.json({ message: `내 기기 ${sent}대로 테스트 푸시를 보냈습니다!` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '테스트 푸시 발송 중 오류가 발생했습니다.' });
  }
});

module.exports = router;
