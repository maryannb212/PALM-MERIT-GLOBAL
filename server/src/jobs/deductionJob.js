import cron from 'node-cron';
import { getClient, query } from '../config/db.js';
import { createNotification } from '../models/notificationModel.js';
import { createWalletLedgerEntry } from '../models/transactionModel.js';

const PLAN_CONFIG = {
  'CREST': { amount: 4000, isDaily: false },
  'SILVER': { amount: 1500, isDaily: false },
  'GOLDEN_BASKET': { amount: 2000, isDaily: false },
  'ISUSU': { amount: 500, isDaily: true }
};

const toWATDate = (date) => {
  const utcStr = date.toLocaleString("en-US", { timeZone: "Africa/Lagos" });
  return new Date(utcStr);
};

const calendarDaysBetween = (watDateA, watDateB) => {
  const a = new Date(watDateA.getFullYear(), watDateA.getMonth(), watDateA.getDate());
  const b = new Date(watDateB.getFullYear(), watDateB.getMonth(), watDateB.getDate());
  return Math.floor((a - b) / (1000 * 60 * 60 * 24));
};

const countExpectedContributions = (startDate, preferredDay, isDaily) => {
  const today = toWATDate(new Date());
  today.setHours(0, 0, 0, 0);
  const start = toWATDate(new Date(startDate));
  start.setHours(0, 0, 0, 0);

  if (start >= today) return 0;

  if (isDaily) {
    return Math.floor((today - start) / (1000 * 60 * 60 * 24));
  }

  const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const targetDayIndex = daysOfWeek.findIndex(d => d.toLowerCase() === (preferredDay || '').toLowerCase());

  if (targetDayIndex === -1) {
    return Math.floor((today - start) / (1000 * 60 * 60 * 24 * 7));
  }

  let count = 0;
  const cursor = new Date(start);

  if (cursor.getDay() !== targetDayIndex) {
    count = 1;
    while (cursor.getDay() !== targetDayIndex) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
    }
  }

  while (cursor < today) {
    count++;
    cursor.setDate(cursor.getDate() + 7);
    cursor.setHours(0, 0, 0, 0);
  }

  return count;
};

export const runStartupCatchupDeductions = async () => {
  console.log('--- Running Startup Catch-up for Missed Deductions ---');
  try {
    const { rows: activePlans } = await query("SELECT * FROM savings_plans WHERE status = 'active'");

    for (const plan of activePlans) {
      const config = PLAN_CONFIG[plan.plan_name];
      if (!config) continue;

      const expectedInstallment = config.amount * (plan.number_of_accounts || 1);
      const expectedCount = countExpectedContributions(plan.start_date, plan.preferred_day, config.isDaily);
      const expectedTotal = expectedCount * expectedInstallment;

      const client = await getClient();
      try {
        await client.query('BEGIN');

        const { rows: lockedPlans } = await client.query('SELECT current_amount FROM savings_plans WHERE id = $1 FOR UPDATE', [plan.id]);
        if (lockedPlans.length === 0) {
          await client.query('ROLLBACK');
          continue;
        }

        const currentAmount = parseFloat(lockedPlans[0].current_amount || 0);

        if (currentAmount < expectedTotal) {
          const targetAmount = parseFloat(plan.target_amount || 0);
          const remainingToTarget = targetAmount > 0 ? Math.floor(targetAmount - currentAmount) : Infinity;
          if (remainingToTarget <= 0) {
            await client.query('ROLLBACK');
            continue;
          }
          const { rows: unresolvedDefaults } = await client.query(
            `SELECT COALESCE(SUM(penalty_amount), 0) AS penalty_amount
             FROM defaults
             WHERE plan_id = $1 AND resolved = FALSE`,
            [plan.id]
          );
          const missedContributionRemaining = Math.floor(
            parseFloat(unresolvedDefaults[0]?.penalty_amount || 0) / 2
          );
          if (missedContributionRemaining >= remainingToTarget) {
            await client.query('ROLLBACK');
            continue;
          }
          const owedAmount = Math.floor(Math.min(expectedTotal - currentAmount, remainingToTarget));
          console.log(`Plan ${plan.id} (${plan.plan_name}) is behind. Expected: N${expectedTotal}, Actual: N${currentAmount}. Catching up N${owedAmount}...`);

          const { rows: users } = await client.query('SELECT id, available_balance FROM users WHERE id = $1 FOR UPDATE', [plan.user_id]);
          if (users.length === 0) throw new Error('User not found');

          const user = users[0];
          const availableBalance = Math.floor(parseFloat(user.available_balance));

          if (availableBalance >= owedAmount) {
            const reference = `CATCHUP-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

            await client.query('UPDATE users SET available_balance = available_balance - $1, wallet_balance = wallet_balance - $1 WHERE id = $2', [owedAmount, user.id]);
            await client.query('UPDATE savings_plans SET current_amount = current_amount + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [owedAmount, plan.id]);
            await client.query(`
              INSERT INTO transactions (user_id, plan_id, type, amount, status, reference)
              VALUES ($1, $2, 'savings', $3, 'completed', $4)
            `, [user.id, plan.id, owedAmount, reference]);
            await createWalletLedgerEntry(client, user.id, 'debit', owedAmount, reference, `Catch-up savings deduction for ${plan.plan_name}`);

            await client.query('COMMIT');

            await createNotification(
              user.id, 'SYSTEM', 'Catch-up Deduction Successful',
              `A catch-up deduction of N${owedAmount.toLocaleString()} was successfully processed for your ${plan.plan_name} plan for previously missed durations.`
            );
            console.log(`Successfully caught up N${owedAmount} for plan ${plan.id}`);
          } else {
            console.log(`Plan ${plan.id} missed deductions, but user has insufficient funds (N${availableBalance}) to catch up N${owedAmount}.`);
            await client.query('ROLLBACK');
          }
        } else {
          await client.query('ROLLBACK');
        }
      } catch (err) {
        await client.query('ROLLBACK');
        console.error(`Error processing catch-up for plan ${plan.id}:`, err);
      } finally {
        client.release();
      }
    }
    console.log('--- Startup Catch-up Complete ---');
  } catch (error) {
    console.error('Error running startup catch-up job:', error);
  }
};

const computeIsDue = (plan, config, lastDeductionDate, watNow, todayDayName) => {
  let isDue = false;

  if (config.isDaily) {
    if (!lastDeductionDate) {
      isDue = true;
    } else {
      const lastWat = toWATDate(new Date(lastDeductionDate));
      if (lastWat.toDateString() !== watNow.toDateString()) {
        isDue = true;
      }
    }
  } else {
    if (!lastDeductionDate) {
      const startWat = toWATDate(new Date(plan.start_date));
      const daysSinceStart = calendarDaysBetween(watNow, startWat);

      // CREST is registered on the chosen day, but the first 4,000 weekly contribution
      // waits until 7 days after registration. Other programmes keep their legacy flow.
      if (plan.plan_name === 'CREST') {
        isDue = daysSinceStart >= 7;
      } else if (plan.preferred_day && plan.preferred_day.trim().toLowerCase() === todayDayName.toLowerCase()) {
        isDue = true;
      } else if (daysSinceStart >= 7) {
        isDue = true;
      }
    } else {
      const lastWat = toWATDate(new Date(lastDeductionDate));
      const daysSinceLast = calendarDaysBetween(watNow, lastWat);
      const preferredDay = (plan.preferred_day || '').trim().toLowerCase();

      if (preferredDay) {
        // A manual Thursday run after a missed Wednesday must not move the
        // weekly schedule to Thursday. Allow a six-day gap so the next
        // Wednesday run remains due, while still requiring the preferred day.
        isDue = preferredDay === todayDayName.toLowerCase() && daysSinceLast >= 6;
      } else if (daysSinceLast >= 7) {
        // Legacy plans without a preferred day keep the old seven-day rule.
        isDue = true;
      }
    }
  }

  return isDue;
};

const processDuePlan = async (plan, config, watDateStr, watNow) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    // Re-check isDue inside the transaction to handle race conditions
    const { rows: lockedPlans } = await client.query('SELECT * FROM savings_plans WHERE id = $1 FOR UPDATE', [plan.id]);
    if (lockedPlans.length === 0) {
      await client.query('ROLLBACK');
      return;
    }

    const targetAmount = parseFloat(lockedPlans[0].target_amount || 0);
    const currentAmountLocked = parseFloat(lockedPlans[0].current_amount || 0);
    const remainingToTarget = targetAmount > 0 ? Math.floor(targetAmount - currentAmountLocked) : Infinity;
    if (remainingToTarget <= 0) {
      console.log(`Plan ${plan.id}: target already reached (N${currentAmountLocked}/N${targetAmount}). Skipping deduction.`);
      await client.query('ROLLBACK');
      return;
    }

    const { rows: unresolvedDefaults } = await client.query(
      `SELECT COALESCE(SUM(penalty_amount), 0) AS penalty_amount
       FROM defaults
       WHERE plan_id = $1 AND resolved = FALSE`,
      [plan.id]
    );
    const missedContributionRemaining = Math.floor(
      (parseFloat(unresolvedDefaults[0]?.penalty_amount || 0) / 2)
    );
    if (remainingToTarget > 0 && missedContributionRemaining >= remainingToTarget) {
      console.log(`Plan ${plan.id}: cycle is complete except for unresolved default payment. Skipping automatic deductions until the default is cleared.`);
      await client.query('ROLLBACK');
      return;
    }

    const { rows: existingTransactions } = await client.query(`
      SELECT created_at FROM transactions
      WHERE plan_id = $1 AND type IN ('savings', 'penalty') AND status = 'completed'
      ORDER BY created_at DESC LIMIT 1
    `, [plan.id]);

    const { rows: todayDefault } = await client.query(`
      SELECT id FROM defaults
      WHERE plan_id = $1 AND missed_date = $2::date LIMIT 1
    `, [plan.id, watDateStr]);

    if (todayDefault.length > 0) {
      await client.query('ROLLBACK');
      return;
    }

    const lastDeductionDate = existingTransactions.length > 0 ? existingTransactions[0].created_at : null;

    if (!computeIsDue(plan, config, lastDeductionDate, watNow, ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][watNow.getDay()])) {
      await client.query('ROLLBACK');
      return;
    }

    const { rows: users } = await client.query('SELECT id, available_balance FROM users WHERE id = $1 FOR UPDATE', [plan.user_id]);
    if (users.length === 0) throw new Error('User not found');

    const balance = Math.floor(parseFloat(users[0].available_balance));
    const ref = `AUTOSAV-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    const perAccountAmount = config.amount;
    const numAccounts = plan.number_of_accounts || 1;
    const fullDue = perAccountAmount * numAccounts;
    const doubledDue = Math.floor(fullDue * 2);
    const payableAccounts = Math.floor(balance / perAccountAmount);
    const payableAmount = payableAccounts * perAccountAmount;
    const savingsAmount = Math.floor(Math.min(payableAmount, fullDue, remainingToTarget));

    if (savingsAmount > 0) {
      await client.query('UPDATE users SET available_balance = available_balance - $1, wallet_balance = wallet_balance - $1 WHERE id = $2', [savingsAmount, plan.user_id]);
      await client.query('UPDATE savings_plans SET current_amount = current_amount + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [savingsAmount, plan.id]);
      await client.query(`INSERT INTO transactions (user_id, plan_id, type, amount, status, reference) VALUES ($1, $2, 'savings', $3, 'completed', $4)`, [plan.user_id, plan.id, savingsAmount, ref]);
      await createWalletLedgerEntry(client, plan.user_id, 'debit', savingsAmount, ref, `Automatic savings deduction for ${plan.plan_name}`);

      console.log(`Plan ${plan.id}: saved N${savingsAmount}.`);
    } else {
      console.log(`Plan ${plan.id}: insufficient funds (N${balance}) to cover even 1 account (N${perAccountAmount}). Defaulting N${fullDue}...`);

      await client.query(`
        INSERT INTO defaults (user_id, plan_id, missed_date, penalty_amount)
        VALUES ($1, $2, $3::date, $4)
      `, [plan.user_id, plan.id, watDateStr, doubledDue]);

      const skipRef = `SKIP-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      await client.query(`INSERT INTO transactions (user_id, plan_id, type, amount, status, reference) VALUES ($1, $2, 'penalty', 0, 'completed', $3)`, [plan.user_id, plan.id, skipRef]);

      console.log(`Plan ${plan.id}: Default created for N${fullDue}.`);
    }

    await client.query('COMMIT');

    if (savingsAmount > 0) {
      let msg = `Your automatic savings deduction of N${savingsAmount.toLocaleString()} for your ${plan.plan_name} plan was successful`;
      if (savingsAmount < fullDue) {
        const paidAccounts = Math.floor(savingsAmount / perAccountAmount);
        msg += ` (${paidAccounts} of ${numAccounts} accounts paid)`;
      }
      msg += '.';
      await createNotification(plan.user_id, 'SYSTEM', 'Savings Deduction Successful', msg);
    } else {
      await createNotification(plan.user_id, 'SYSTEM', 'Missed Contribution',
        `Your ${plan.plan_name} plan contribution of N${fullDue.toLocaleString()} was not deducted due to insufficient wallet balance. A default of N${doubledDue.toLocaleString()} (missed contribution + penalty) has been recorded.`);
    }
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(`Error processing deduction for plan ${plan.id}:`, err);
  } finally {
    client.release();
  }
};

export const runDeductionJob = async () => {
  console.log('Running automatic savings deduction job...');
  try {
    const watNow = toWATDate(new Date());
    const todayDayName = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][watNow.getDay()];
    const watDateStr = watNow.getFullYear() + '-' +
      String(watNow.getMonth() + 1).padStart(2, '0') + '-' +
      String(watNow.getDate()).padStart(2, '0');

    // Step 1: Get all active plans
    const { rows: activePlans } = await query("SELECT * FROM savings_plans WHERE status = 'active'");
    console.log(`Total active plans: ${activePlans.length}`);

    if (activePlans.length === 0) {
      return { success: true, message: 'No active plans found.' };
    }

    const planIds = activePlans.map(p => p.id);

    // Step 2: Batch query last transaction dates for all plans
    const { rows: lastTxRows } = await query(`
      SELECT DISTINCT ON (plan_id) plan_id, created_at
      FROM transactions
      WHERE plan_id = ANY($1) AND type IN ('savings', 'penalty') AND status = 'completed'
      ORDER BY plan_id, created_at DESC
    `, [planIds]);

    // Step 3: Batch query today's defaults for all plans
    const { rows: todayDefaults } = await query(`
      SELECT plan_id FROM defaults
      WHERE plan_id = ANY($1) AND missed_date = $2::date
    `, [planIds, watDateStr]);

    // Step 3b: Find cycles that would be complete after clearing their defaults.
    // A default contributes half of its penalty amount back to savings.
    const { rows: unresolvedDefaults } = await query(`
      SELECT plan_id, COALESCE(SUM(penalty_amount), 0) AS penalty_amount
      FROM defaults
      WHERE plan_id = ANY($1) AND resolved = FALSE
      GROUP BY plan_id
    `, [planIds]);

    // Step 4: Build lookup maps
    const lastTxByPlan = {};
    for (const row of lastTxRows) {
      lastTxByPlan[row.plan_id] = row.created_at;
    }
    const todayDefaultPlans = new Set(todayDefaults.map(d => d.plan_id));
    const defaultCompletionPlanIds = new Set();
    for (const row of unresolvedDefaults) {
      const plan = activePlans.find(p => p.id === row.plan_id);
      if (!plan) continue;
      const remainingToTarget = Math.floor(
        parseFloat(plan.target_amount || 0) - parseFloat(plan.current_amount || 0)
      );
      const missedContributionRemaining = Math.floor(parseFloat(row.penalty_amount || 0) / 2);
      if (remainingToTarget > 0 && missedContributionRemaining >= remainingToTarget) {
        defaultCompletionPlanIds.add(row.plan_id);
      }
    }

    // Step 5: Pre-compute which plans are due (no transactions needed)
    const duePlans = [];
    for (const plan of activePlans) {
      const config = PLAN_CONFIG[plan.plan_name];
      if (!config) continue;
      if (todayDefaultPlans.has(plan.id)) continue;
      if (defaultCompletionPlanIds.has(plan.id)) continue;

      const lastDeductionDate = lastTxByPlan[plan.id] || null;
      if (computeIsDue(plan, config, lastDeductionDate, watNow, todayDayName)) {
        duePlans.push(plan);
      }
    }

    console.log(`Plans due for processing: ${duePlans.length}`);

    // Step 6: Process only due plans in individual transactions
    for (const plan of duePlans) {
      const config = PLAN_CONFIG[plan.plan_name];
      await processDuePlan(plan, config, watDateStr, watNow);
    }

    return { success: true, message: 'Deduction job completed.' };
  } catch (error) {
    console.error('Error running deduction job:', error);
    throw error;
  }
};

export const startDeductionJob = () => {
  cron.schedule('0 18 * * *', async () => {
    console.log('--- Starting Daily Tasks (6PM WAT) ---');
    try {
      await runDeductionJob();
    } catch (error) {
      console.error('Error in deduction cron execution:', error);
    }
  }, { timezone: 'Africa/Lagos' });
};
