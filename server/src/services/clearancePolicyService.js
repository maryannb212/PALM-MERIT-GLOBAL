import { createNotification } from '../models/notificationModel.js';

export const CLEARANCE_MIN_WEEKS = 5;

export const evaluateClearanceRestrictions = async (
  client,
  userId,
  planId,
  planOverride = null
) => {
  let plan = planOverride;

  if (!plan) {
    const { rows } = await client.query(
      `SELECT id, plan_name, status, clearance_required
       FROM savings_plans
       WHERE id = $1 AND user_id = $2`,
      [planId, userId]
    );
    plan = rows[0] || null;
  }

  if (!plan) {
    const error = new Error('Plan not found or unauthorized');
    error.code = 'CLEARANCE_PLAN_NOT_FOUND';
    throw error;
  }

  const { rows: weeklyRows } = await client.query(
    `SELECT COUNT(DISTINCT DATE_TRUNC(
              'week',
              t.created_at AT TIME ZONE 'Africa/Lagos'
            ))::int AS completed_weeks
     FROM transactions t
     WHERE t.plan_id = $1
       AND t.user_id = $2
       AND t.type IN ('savings', 'contribution')
       AND t.status = 'completed'`,
    [plan.id, userId]
  );

  const { rows: userDefaultRows } = await client.query(
    `SELECT COUNT(*)::int AS count
     FROM defaults
     WHERE user_id = $1 AND resolved = FALSE`,
    [userId]
  );

  const { rows: downlineDefaultRows } = await client.query(
    `SELECT DISTINCT d.user_id, u.first_name, u.last_name
     FROM referral_codes rc
    LEFT JOIN savings_plans sp ON sp.id = rc.plan_id
     JOIN defaults d ON d.user_id = rc.used_by_user_id
     JOIN users u ON u.id = d.user_id
     WHERE rc.user_id = $1
       AND rc.used_by_user_id IS NOT NULL
       AND d.resolved = FALSE
      AND sp.status IS DISTINCT FROM 'settled'
     ORDER BY u.first_name, u.last_name`,
    [userId]
  );

  const completedWeeks = Number(weeklyRows[0]?.completed_weeks || 0);
  const userDefaultCount = Number(userDefaultRows[0]?.count || 0);
  const downlineDefaultCount = downlineDefaultRows.length;
  const reasons = [];
  const reasonCodes = [];

  if (completedWeeks < CLEARANCE_MIN_WEEKS) {
    reasonCodes.push('WEEKS');
    reasons.push(
      `Your active savings is not up to ${CLEARANCE_MIN_WEEKS} weeks (${completedWeeks} of ${CLEARANCE_MIN_WEEKS} completed savings weeks).`
    );
  }

  if (userDefaultCount > 0) {
    reasonCodes.push('USER_DEFAULT');
    reasons.push(
      `You have ${userDefaultCount} unresolved default${userDefaultCount === 1 ? '' : 's'} that must be cleared before clearance.`
    );
  }

  if (downlineDefaultCount > 0) {
    reasonCodes.push('DOWNLINE_DEFAULT');
    const names = downlineDefaultRows
      .map((row) => `${row.first_name} ${row.last_name}`.trim())
      .filter(Boolean);
    const downlineLabel = names.length > 0
      ? ` (${names.join(', ')})`
      : '';
    reasons.push(
      `${downlineDefaultCount} downline${downlineDefaultCount === 1 ? '' : 's'} ${downlineDefaultCount === 1 ? 'has' : 'have'} unresolved default${downlineDefaultCount === 1 ? '' : 's'}${downlineLabel}. Resolve the downline default${downlineDefaultCount === 1 ? '' : 's'} before clearance.`
    );
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    details: {
      planId: plan.id,
      planName: plan.plan_name,
      completedWeeks,
      requiredWeeks: CLEARANCE_MIN_WEEKS,
      userDefaultCount,
      downlineDefaultCount,
      reasonCodes,
      downlineNames: downlineDefaultRows.map(
        (row) => `${row.first_name} ${row.last_name}`.trim()
      )
    }
  };
};

export const createClearanceRestrictionError = (reasons, details = {}) => {
  const error = new Error('Clearance is currently restricted.');
  error.code = 'CLEARANCE_RESTRICTED';
  error.reasons = reasons;
  error.details = details;
  return error;
};

export const notifyClearanceRestriction = async (
  userId,
  planId,
  reasons,
  details = {}
) => {
  const reasonCodes = Array.isArray(details.reasonCodes)
    ? details.reasonCodes
    : [];

  const watDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
  const eventKey = `clearance-restricted-${userId}-${planId || 'bulk'}-${watDate}-${reasonCodes.join('-')}`;
  const message = `Clearance is currently restricted.\n${reasons.join('\n')}`;

  try {
    await createNotification(
      userId,
      'ALERT',
      'Clearance Restricted',
      message,
      eventKey
    );
    return true;
  } catch (error) {
    console.error('Failed to create clearance restriction notification:', error);
    return false;
  }
};
